"""Docling's OCR runs on the ONNX models inside the installed ``rapidocr`` package.

Left on automatic, Docling can pick RapidOCR's PyTorch engine, which downloads its models on
first use and loads them without checking them. The first tests stub Docling, so they run without
the ``parse`` extra. The last one runs the real engine and is skipped when it is not installed.
"""

from __future__ import annotations

import sys
import tomllib
import types
from pathlib import Path

import pytest

from reliquary_tc_docs_ingest import pipeline
from reliquary_tc_docs_ingest.contracts import SourceRef

_SERVICE = Path(__file__).resolve().parent.parent


class _PdfPipelineOptions:
    def __init__(self) -> None:
        self.ocr_options: object = "auto"


class _ThreadedPdfPipelineOptions(_PdfPipelineOptions):
    pass


class _OtherPipelineOptions:
    pass


class _RapidOcrOptions:
    def __init__(self, **fields: object) -> None:
        self.fields = fields


class _FormatOption:
    def __init__(self, pipeline_options: object) -> None:
        self.pipeline_options = pipeline_options


class _DocumentConverter:
    last: _DocumentConverter

    def __init__(self) -> None:
        self.format_to_options = {
            "pdf": _FormatOption(_ThreadedPdfPipelineOptions()),
            "image": _FormatOption(_ThreadedPdfPipelineOptions()),
            "mets_gbs": _FormatOption(_PdfPipelineOptions()),
            "docx": _FormatOption(_OtherPipelineOptions()),
        }
        self.ocr_at_convert: dict[str, object] = {}
        type(self).last = self

    def convert(self, uri: str) -> types.SimpleNamespace:
        self.ocr_at_convert = {
            name: getattr(option.pipeline_options, "ocr_options", None)
            for name, option in self.format_to_options.items()
        }
        document = types.SimpleNamespace(export_to_markdown=lambda: f"# {uri}")
        return types.SimpleNamespace(document=document)


@pytest.fixture
def rapidocr_dir(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Path:
    """Stub docling and rapidocr, and return the stub rapidocr package directory."""
    converter = types.ModuleType("docling.document_converter")
    converter.DocumentConverter = _DocumentConverter  # type: ignore[attr-defined]
    options = types.ModuleType("docling.datamodel.pipeline_options")
    options.PdfPipelineOptions = _PdfPipelineOptions  # type: ignore[attr-defined]
    options.RapidOcrOptions = _RapidOcrOptions  # type: ignore[attr-defined]
    rapidocr = types.ModuleType("rapidocr")
    rapidocr.__file__ = str(tmp_path / "rapidocr" / "__init__.py")
    for module in (
        types.ModuleType("docling"),
        types.ModuleType("docling.datamodel"),
        converter,
        options,
        rapidocr,
    ):
        monkeypatch.setitem(sys.modules, module.__name__, module)
    return tmp_path / "rapidocr"


def test_every_ocr_format_uses_the_packaged_onnx_models(rapidocr_dir: Path) -> None:
    parsed = pipeline.parse(SourceRef(uri="scan.pdf"), "docling")

    assert parsed.markdown == "# scan.pdf"
    used = _DocumentConverter.last.ocr_at_convert
    models = rapidocr_dir / "models"
    for name in ("pdf", "image", "mets_gbs"):
        ocr = used[name]
        assert isinstance(ocr, _RapidOcrOptions), name
        assert ocr.fields == {
            "backend": "onnxruntime",
            "det_model_path": str(models / "PP-OCRv6_det_small.onnx"),
            "cls_model_path": str(models / "ch_ppocr_mobile_v2.0_cls_mobile.onnx"),
            "rec_model_path": str(models / "PP-OCRv6_rec_small.onnx"),
        }


def test_formats_without_ocr_are_left_alone(rapidocr_dir: Path) -> None:
    pipeline.parse(SourceRef(uri="report.docx"), "docling")

    assert _DocumentConverter.last.ocr_at_convert["docx"] is None


def test_parse_extra_locks_the_onnx_engine() -> None:
    lock = tomllib.loads((_SERVICE / "uv.lock").read_text(encoding="utf-8"))
    service = next(p for p in lock["package"] if p["name"] == "reliquary-tc-docs-ingest")
    parse = {dep["name"] for dep in service["optional-dependencies"]["parse"]}

    assert {"docling", "onnxruntime", "rapidocr"} <= parse


def test_locked_rapidocr_is_the_version_whose_model_files_were_checked() -> None:
    """rapidocr has renamed its packaged models in minor releases, and CI does not install it.

    On a bump, install the ``parse`` extra, run ``test_real_engine_reads_text_without_a_download``
    and fix the file names in ``pipeline._ocr_options`` if it fails, then update the version here.
    """
    lock = tomllib.loads((_SERVICE / "uv.lock").read_text(encoding="utf-8"))
    versions = [p["version"] for p in lock["package"] if p["name"] == "rapidocr"]

    assert versions == ["3.9.2"]


def test_real_engine_reads_text_without_a_download(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("docling", "rapidocr", "onnxruntime"):
        pytest.importorskip(name)
    import numpy as np
    import requests
    import torch
    from docling.datamodel.accelerator_options import AcceleratorOptions
    from docling.models.stages.ocr.rapid_ocr_model import RapidOcrModel
    from PIL import Image, ImageDraw, ImageFont

    def refuse(*args: object, **kwargs: object) -> None:
        raise AssertionError(f"unexpected call: {args}")

    monkeypatch.setattr(requests, "get", refuse)
    monkeypatch.setattr(torch, "load", refuse)

    page = Image.new("RGB", (900, 160), "white")
    ImageDraw.Draw(page).text(
        (30, 45), "Rate limit 60", fill="black", font=ImageFont.load_default(56)
    )
    engine = RapidOcrModel(
        enabled=True,
        artifacts_path=None,
        options=pipeline._ocr_options(),
        accelerator_options=AcceleratorOptions(device="cpu"),
    )
    text = " ".join(engine.reader(np.asarray(page)).txts)

    assert text.replace(" ", "") == "Ratelimit60"
