import { randomBytes } from "node:crypto";

import { Config } from "~/server/config";
import { appRuntime } from "~/server/runtime";

let giteaOrigin: string | undefined;

const imageOrigin = () =>
  (giteaOrigin ??= new URL(appRuntime().runSync(Config).gitea.publicUrl)
    .origin);

const policy = (scriptSources: string) =>
  `default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'; img-src 'self' data: blob: ${imageOrigin()}; media-src 'self' blob:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src ${scriptSources}; connect-src 'self'; manifest-src 'self'`;

export const newNonce = () => randomBytes(16).toString("base64");

export const pagePolicy = (nonce: string) => policy(`'self' 'nonce-${nonce}'`);

type Headers = Readonly<
  Record<
    | "Content-Security-Policy"
    | "Permissions-Policy"
    | "Referrer-Policy"
    | "X-Content-Type-Options"
    | "X-Frame-Options",
    string
  >
>;

let headers: Headers | undefined;

export const securityHeaders = (): Headers =>
  (headers ??= {
    "Content-Security-Policy": policy("'self'"),
    "Permissions-Policy":
      "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
  });
