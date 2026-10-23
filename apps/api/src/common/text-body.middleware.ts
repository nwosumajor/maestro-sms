// =============================================================================
// A text body, read on ONE route, up to a ceiling — with no new dependency
// =============================================================================
// The settlement import (finance 7c) takes the file itself as the body, and a
// 20,000-line file is over a megabyte: past the JSON default every other route
// keeps. This reads a `text/csv` / `text/plain` body into `req.body` as a string
// for the routes it is applied to, and refuses one past the ceiling (413).
//
// // GOTCHA, and why this is not `import { text } from "express"`: express is
// // not a DECLARED dependency of the API — it arrives transitively through
// // @nestjs/platform-express. In the workspace it resolved, every test passed
// // and the module graph compiled; in the production image, which installs only
// // declared dependencies, the API died at boot with "Cannot find module
// // 'express'". `an-import-the-image-cannot-resolve.spec.ts` now fails on it.
// =============================================================================

import { Injectable, PayloadTooLargeException, type NestMiddleware } from "@nestjs/common";
import type { NextFunction, Request, Response } from "express";

export function textBodyMiddleware(limitBytes: number) {
  @Injectable()
  class TextBody implements NestMiddleware {
    use(req: Request, _res: Response, next: NextFunction): void {
      const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
      if (type !== "text/csv" && type !== "text/plain") return next();
      const declared = Number(req.headers["content-length"] ?? "0");
      if (declared > limitBytes) return next(new PayloadTooLargeException(`The file is larger than ${Math.floor(limitBytes / 1024 / 1024)} MB — split it.`));
      const parts: Buffer[] = [];
      let size = 0;
      let done = false;
      req.on("data", (chunk: Buffer) => {
        if (done) return;
        size += chunk.length;
        if (size > limitBytes) {
          done = true;
          req.removeAllListeners("data");
          next(new PayloadTooLargeException(`The file is larger than ${Math.floor(limitBytes / 1024 / 1024)} MB — split it.`));
          return;
        }
        parts.push(chunk);
      });
      req.on("end", () => {
        if (done) return;
        done = true;
        (req as Request & { body: unknown }).body = Buffer.concat(parts).toString("utf8");
        next();
      });
      req.on("error", (err) => {
        if (done) return;
        done = true;
        next(err);
      });
    }
  }
  return TextBody;
}
