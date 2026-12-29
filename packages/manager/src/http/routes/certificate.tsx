import { Hono } from "hono";
import { addressesOf } from "../../addresses.js";
import { readAuthority } from "../../tls/authority.js";
import { CertificatePage } from "../../ui/pages/certificate.js";
import type { AppEnv } from "../context.js";

/** Network mode's own certificate authority: what to trust, and how. No login. */
export const certificateRoutes = new Hono<AppEnv>();

certificateRoutes.get("/certificate", (c) => {
  const { config } = c.var.deps;
  const authority = readAuthority(config);
  const url = addressesOf(config).certificate;
  if (!authority || !url) return c.text("App Toolchest has no certificate authority of its own here.", 404);
  return c.html(<CertificatePage fingerprint={authority.fingerprint} expires={authority.expires} url={url} />);
});

certificateRoutes.get("/ca.crt", (c) => {
  const authority = readAuthority(c.var.deps.config);
  if (!authority) return c.text("App Toolchest has no certificate authority of its own here.", 404);
  return c.body(authority.pem, 200, {
    "content-type": "application/x-x509-ca-cert",
    "content-disposition": 'attachment; filename="app-toolchest-ca.crt"',
  });
});
