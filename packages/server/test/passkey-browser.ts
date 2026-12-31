// What the review suites do with a passkey in a signed-in browser, over the requests a page sends. The
// authenticator is software (webauthn-authenticator.ts); the ceremonies and their checks are the
// server's own. No test runner is imported, so the Bun suites use this too.
import { get, type Jar, type OperatorFixture } from "./as-operator-harness";
import { VirtualAuthenticator } from "./webauthn-authenticator";

/** Post JSON as the page's script does, with the session cookie and the same-origin header. */
export function sendJson(
  browser: OperatorFixture,
  jar: Jar,
  path: string,
  extra: object,
  body: unknown,
): Promise<Response> {
  const headers = {
    "content-type": "application/json",
    origin: browser.issuer,
    cookie: jar.header(),
    ...extra,
  };
  const init = { method: "POST", headers, body: JSON.stringify(body) };
  return Promise.resolve(browser.app.request(browser.url(path), init));
}

/** The same for a request that has to succeed: the JSON it answers with. */
export async function postJson(...request: Parameters<typeof sendJson>): Promise<unknown> {
  const res = await sendJson(...request);
  const text = await res.text();
  if (res.status !== 200) throw new Error(`${request[2]}: ${res.status} ${text}`);
  return JSON.parse(text);
}

/** One attribute of the element with this id, found by plain search of the page. */
export function attributeOf(html: string, id: string, attribute: string): string {
  const start = html.indexOf(`id="${id}"`);
  const tag = start < 0 ? "" : html.slice(start, html.indexOf(">", start));
  const marker = `${attribute}="`;
  const at = tag.indexOf(marker);
  if (at < 0) return "";
  const from = at + marker.length;
  return tag.slice(from, tag.indexOf('"', from));
}

/** The signed-in operator enrols a passkey on the account page, as a browser would. */
export async function enrolPasskey(browser: OperatorFixture, jar: Jar) {
  const authenticator = new VirtualAuthenticator(browser.issuer, new URL(browser.issuer).hostname);
  const page = await get(browser, "/oauth/account", jar);
  const token = { "x-csrf-token": attributeOf(page.text, "passkey", "data-csrf") };
  const options = await postJson(browser, jar, "/oauth/passkey/register/options", token, {});
  const response = authenticator.register(options as Parameters<typeof authenticator.register>[0]);
  await postJson(browser, jar, "/oauth/passkey/register/verify", token, { response });
  return authenticator;
}
