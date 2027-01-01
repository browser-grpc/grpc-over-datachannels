// Run from the repository root against private and exported protoc plugins.
import {execFileSync} from "node:child_process";
import {existsSync,mkdtempSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import assert from "node:assert/strict";
import {LANGS} from "../../js/test/interop-languages.mjs";

const dir=mkdtempSync(join(tmpdir(),"zk-codegen-"));
const web="webapp/protoc-gen-grpc-dc.mjs";
// Use the same generator options as the trust example's checked-in bindings.
const bindings={
  js:{ext:"js",base:"",options:"shared_pb=runtime,pb_runtime_import=../../js/src/grpc-dc-protobuf.js"},
  go:{ext:"go",base:"native/go/pb",options:"shared_pb=runtime"},
  rust:{ext:"rs",base:"native/rust/src",options:"shared_pb=runtime,impl_message=true"},
};
try {
  for (const lang of ["js",...Object.keys(LANGS)]) {
    const binding=bindings[lang];
    for (const plugin of ["bin/protoc-gen-grpc-dc-"+lang,...(existsSync(web)?[web]:[])]) {
      const run=(name,...args)=>execFileSync("protoc",["-I","proto","-I","examples/trust",
        "--plugin=protoc-gen-grpc-dc-"+lang+"="+plugin,"--grpc-dc-"+lang+"_out="+dir,
        ...(!args.length && binding ? ["--grpc-dc-"+lang+"_opt="+binding.options] : []),
        ...args,"examples/trust/"+name+".proto"],{stdio:"pipe",env:{...process.env,GRPC_DC_LANG:lang}});
      if(lang!=="js") assert.throws(()=>run("feed"),/zk_membership requires/);
      else {
        run("feed");
        for(const file of ["feed_grpc_dc.js","feed_pb.js"])
          assert.deepEqual(readFileSync(join(dir,file)),readFileSync(join("examples/trust",file)));
      }
      if (!binding) {
        assert.throws(()=>run("trust"),/zk_membership requires/);
        continue;
      }
      run("trust");
      const {ext,base}=binding;
      for (const file of ["trust_grpc_dc."+ext,"trust_pb."+ext])
        assert.equal(readFileSync(join(dir,file),"utf8"),readFileSync(join("examples/trust",base,file),"utf8"),lang+" "+file);
      for (const option of ["auth_config=json","auth_gateway=policy"])
        assert.throws(()=>run("trust","--grpc-dc-"+lang+"_opt="+option),/zk_membership requires/);
    }
  }
  console.log("Membership service parity and unsupported target rejection OK");
} finally {rmSync(dir,{recursive:true,force:true});}
