// Control messages belong to the upstream runner. Only the RPCs themselves
// go through the generated client/server. Keep stdout binary-clean.
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { createFileRegistry, create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { FileDescriptorSetSchema } from "@bufbuild/protobuf/wkt";

const dir = process.env.CONFORMANCE_GEN;
export const generated = await import(pathToFileURL(dir + "/service_grpc_dc.js"));
export const { Any } = await import(pathToFileURL(dir + "/any_pb.js"));
export const messages = await import(pathToFileURL(dir + "/service_pb.js"));
const registry = createFileRegistry(fromBinary(FileDescriptorSetSchema, readFileSync(dir + "/schema.bin")));
const namespace = "connectrpc.conformance.v1.";
export const service = registry.getService(namespace + "ConformanceService");

export async function* requests(role) {
  const schema = registry.getMessage(namespace + role + "CompatRequest");
  let buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const length = buffer.readUInt32BE();
      if (length > 64 * 1024 * 1024) throw new Error("oversized runner message");
      if (buffer.length < 4 + length) break;
      yield fromBinary(schema, buffer.subarray(4, 4 + length));
      buffer = buffer.subarray(4 + length);
    }
  }
  if (buffer.length) throw new Error("truncated runner message");
}

export async function reply(role, response) {
  const schema = registry.getMessage(namespace + role + "CompatResponse");
  const bytes = toBinary(schema, create(schema, response));
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(bytes.length);
  if (!process.stdout.write(Buffer.concat([prefix, bytes]))) await once(process.stdout, "drain");
}
