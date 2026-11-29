// Eliza oracle (connect-es): the official connect-es
// server handler for eliza.v1.ElizaService over HTTP/2
// (h2c), behavior-identical to the connect-go oracle
// (oracle/connect-eliza): Say / SayMany / Chat, same
// error, same x-echo -> x-echo-back header echo and
// x-eliza-trailer trailer, so the differential harness
// can assert identical observables against both of
// Buf's implementations.
//
//   node server.mjs [port]   (default 18101)

import { createServer } from "node:http2";
import { readFileSync } from "node:fs";

import { ConnectError, Code } from "@connectrpc/connect";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { fileDesc, serviceDesc } from "@bufbuild/protobuf/codegenv2";
import {
  FileDescriptorProtoSchema,
  FileDescriptorSetSchema,
} from "@bufbuild/protobuf/wkt";

const set = fromBinary(
  FileDescriptorSetSchema,
  readFileSync(new URL("../../fixtures/eliza_descriptor_set.bin", import.meta.url)),
);
const file = fileDesc(
  Buffer.from(toBinary(FileDescriptorProtoSchema, set.file[0])).toString("base64"),
);
const ElizaService = serviceDesc(file, 0);

const impl = {
  say(req, ctx) {
    if (!req.sentence) {
      throw new ConnectError("sentence is required", Code.InvalidArgument);
    }
    const echo = ctx.requestHeader.get("x-echo");
    if (echo) ctx.responseHeader.set("x-echo-back", echo);
    ctx.responseTrailer.set("x-eliza-trailer", "done");
    return { sentence: `You said: ${req.sentence}` };
  },
  async *sayMany(req) {
    for (const word of req.sentence.split(" ").filter(Boolean)) {
      yield { sentence: word };
    }
  },
  async *chat(requests) {
    for await (const req of requests) {
      yield { sentence: `Eliza: you said "${req.sentence}"` };
    }
  },
};

const port = Number(process.argv[2] ?? 18101);
const handler = connectNodeAdapter({
  routes: (router) => router.service(ElizaService, impl),
});
const server = createServer(handler);
server.listen(port, "127.0.0.1", () => {
  console.log(`eliza oracle (connect-es) listening on 127.0.0.1:${port}`);
});
