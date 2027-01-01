import {existsSync} from "node:fs";

// In a source checkout compare the browser plugin to Racket. In an
// export run the npm plugin against the independently staged bin wrappers.
const source = new URL("../../webapp/",import.meta.url);
export const pluginRoot = existsSync(new URL("protoc-gen-grpc-dc.mjs",source))
  ? source : new URL("../plugin/",import.meta.url);
