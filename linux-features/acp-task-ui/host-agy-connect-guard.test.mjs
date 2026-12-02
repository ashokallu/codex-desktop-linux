import assert from "node:assert/strict";
import { test } from "node:test";
import { AGY_PERSONAL_OAUTH_AUTHORITIES, bindAgyPersonalOAuthUrl, collectAgyObservedAuthorities,
  validateAgyCallbackPort, validateAgyPersonalOAuthCallback } from "./host-agy-connect-guard.mjs";

const redirect = "http://127.0.0.1:41713/";
const state = "exact_instance_state_123456";
const auth = `https://accounts.google.com/o/oauth2/v2/auth?response_type=code&state=${state}&redirect_uri=${encodeURIComponent(redirect)}`;

test("AGY handoff binds one pinned authorization URL and exact callback", () => {
  const binding = bindAgyPersonalOAuthUrl(auth);
  assert.equal(binding.callbackOrigin, "http://127.0.0.1:41713");
  assert.equal(binding.callbackPath, "/");
  assert.equal(Object.isFrozen(binding), true);
  const reply = `${redirect}?code=code_fixture&state=${state}`;
  assert.equal(validateAgyPersonalOAuthCallback(binding, reply), reply);
});

test("AGY handoff rejects substituted callback, duplicate fields, and secret-bearing errors", () => {
  const binding = bindAgyPersonalOAuthUrl(auth);
  for (const raw of [
    `${redirect}?code=code_fixture&state=wrong_instance_state`,
    `http://127.0.0.1:41714/?code=code_fixture&state=${state}`,
    `http://localhost:41713/?code=code_fixture&state=${state}`,
    `http://127.0.0.1:41713/oauth/callback?code=code_fixture&state=${state}`,
    `${redirect}?code=code_fixture&code=second_code&state=${state}`,
    `${redirect}?error=access_denied&code=code_fixture&state=${state}`,
  ]) {
    assert.throws(() => validateAgyPersonalOAuthCallback(binding, raw), (error) =>
      !error.message.includes("code_fixture") && !error.message.includes("wrong_instance_state"));
  }
});

test("AGY handoff rejects unpinned authorization sources and redirect injection", () => {
  for (const raw of [
    auth.replace("accounts.google.com", "accounts.google.com.evil.example"),
    auth.replace("https:", "http:"),
    `${auth}&redirect_uri=${encodeURIComponent(redirect)}`,
    auth.replace("127.0.0.1", "localhost"),
    auth.replace("41713", "0"),
    `${auth}\nAuthorization: bearer fixture`,
  ]) {
    assert.throws(() => bindAgyPersonalOAuthUrl(raw), /pinned callback contract/);
  }
});

test("AGY callback ports and observed CONNECT authorities stay exact", () => {
  const binding = bindAgyPersonalOAuthUrl(auth);
  assert.equal(validateAgyCallbackPort("41713"), 41713);
  for (const port of ["0", "9", "1023", "65536", "041713"]) {
    assert.throws(() => validateAgyCallbackPort(port));
  }
  // The sandbox never reaches accounts.google.com: the owner's browser does,
  // on the host. Only exact source-derived Google API hosts may be declared.
  assert.deepEqual(collectAgyObservedAuthorities(binding,
    ["www.googleapis.com:443", "oauth2.googleapis.com:443"]).authorities,
    ["oauth2.googleapis.com:443", "www.googleapis.com:443"]);
  assert.deepEqual(collectAgyObservedAuthorities(binding,
    [...AGY_PERSONAL_OAUTH_AUTHORITIES]).authorities, [...AGY_PERSONAL_OAUTH_AUTHORITIES]);
  for (const authority of ["*.googleapis.com:443", "localhost:443",
    "oauth2.googleapis.com:80", "OAUTH2.GOOGLEAPIS.COM:443",
    "evil.example:443", "accounts.google.com:443",
    // A suffix match used to admit any googleapis.com subdomain. It no longer does.
    "other.googleapis.com:443"]) {
    assert.throws(() => collectAgyObservedAuthorities(binding, [authority]));
  }
  assert.throws(() => collectAgyObservedAuthorities(binding,
    ["oauth2.googleapis.com:443", "oauth2.googleapis.com:443"]));
  assert.throws(() => collectAgyObservedAuthorities(binding, []));
});
