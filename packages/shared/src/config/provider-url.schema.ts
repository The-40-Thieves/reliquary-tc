import { z } from "zod";

// Provider adapters append their own routes. Base URLs must be HTTP endpoint prefixes,
// not credential containers. This leaf is isomorphic, like the other config schemas.
type UrlCtor = new (
  input: string,
) => {
  protocol: string;
  username: string;
  password: string;
};

export const ProviderBaseUrlSchema = z.url().refine(
  (value) => {
    const URLClass = (globalThis as { URL?: UrlCtor }).URL;
    if (typeof URLClass !== "function" || value.includes("?") || value.includes("#")) return false;
    try {
      const url = new URLClass(value);
      return (
        (url.protocol === "http:" || url.protocol === "https:") &&
        url.username === "" &&
        url.password === ""
      );
    } catch {
      return false;
    }
  },
  { message: "Use an HTTP(S) endpoint prefix without userinfo, query parameters or fragments." },
);
