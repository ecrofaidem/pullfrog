import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "arktype";
import { fileTypeFromBuffer } from "file-type";
import { apiFetch } from "../utils/apiFetch.ts";
import { log } from "../utils/cli.ts";
import type { ToolContext } from "./server.ts";
import { execute, tool } from "./shared.ts";

const UploadFileParams = type({
  path: type.string.describe("absolute path to file to upload"),
});

// Uploads run outside the shell sandbox. Check the opened file and cap the bytes read
// even if a writer appends data after the size check.
export function readUploadable(ctx: ToolContext, file: string): Buffer {
  const maxBytes = 10 * 1024 * 1024;
  const real = fs.realpathSync(file);
  const within = (root: string) => real === root || real.startsWith(root + path.sep);
  const roots = [...ctx.toolState.repos.values()].map(repo => repo.dir).concat(ctx.tmpdir);
  const denied = [...(ctx.secretDenyPaths ?? []), "/proc", "/sys", "/var/lib/pullfrog"];
  if (process.env.RUNNER_TEMP) denied.push(path.join(process.env.RUNNER_TEMP, "_runner_file_commands"));
  if (!roots.some(root => within(fs.realpathSync(root))) ||
      denied.some(root => fs.existsSync(root) && within(fs.realpathSync(root))) ||
      /(?:^|\/)\.git(?:\/|$)|\/askpass-[^/]+\.js$/i.test(real)) {
    throw new Error("upload_file only accepts files in a checkout or the run's temp directory");
  }

  const fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Expected a regular file with one link");
    const opened = process.platform === "linux" ? fs.readlinkSync(`/proc/self/fd/${fd}`) : fs.realpathSync(real);
    const resolved = fs.statSync(opened);
    if (opened !== real || resolved.ino !== stat.ino || resolved.dev !== stat.dev) throw new Error("File changed while opening");
    if (stat.size > maxBytes) throw new Error("upload_file is limited to 10MB");
    const bytes = Buffer.alloc(stat.size);
    if (fs.readSync(fd, bytes) !== bytes.length) throw new Error("File changed while reading");
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

export function UploadFileTool(ctx: ToolContext) {
  return tool({
    name: "upload_file",
    mutates: true,
    description:
      "upload a file to get a permanent public URL. use for screenshots, artifacts, or any files you want to reference in PRs/comments. max 10MB, images/text/archives allowed. when embedding uploaded images in comments or PR bodies, always use markdown image syntax: ![description](url)",
    parameters: UploadFileParams,
    execute: execute(async (params) => {
      // read file from disk eagerly on purpose to avoid its content being changed by the time it's uploaded
      const buffer = readUploadable(ctx, params.path);
      const filename = path.basename(params.path);
      const contentLength = buffer.length;

      const fileType = await fileTypeFromBuffer(buffer);
      const contentType = fileType?.mime || "application/octet-stream";

      const response = await apiFetch({
        path: "/api/upload/signed-url",
        method: "POST",
        headers: {
          Authorization: `Bearer ${ctx.apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          filename,
          contentType,
          contentLength,
        }),
      });

      if (!response.ok) {
        const error = await response.text();
        throw new Error(`failed to get upload URL: ${error}`);
      }

      const { uploadUrl, publicUrl, contentDisposition } = (await response.json()) as {
        uploadUrl: string;
        publicUrl: string;
        contentDisposition?: string | undefined;
      };

      const uploadResponse = await fetch(uploadUrl, {
        method: "PUT",
        headers: {
          "Content-Type": contentType,
          // should be set automatically, but given this header is signed it's better to be explicit
          "Content-Length": String(contentLength),
          ...(contentDisposition && { "Content-Disposition": contentDisposition }),
        },
        body: buffer,
      });

      if (!uploadResponse.ok) {
        throw new Error(`failed to upload file: ${uploadResponse.statusText}`);
      }

      log.info(`» uploaded file ${publicUrl}`);

      return { success: true, publicUrl, filename, contentLength, contentType };
    }),
  });
}
