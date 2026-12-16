import { execFileSync } from "node:child_process";
import { sign, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function bytes(value: Buffer): Buffer {
  const header = Buffer.alloc(3);
  header[0] = 0x59;
  header.writeUInt16BE(value.length, 1);
  return Buffer.concat([header, value]);
}

// An ephemeral development chain and a detached, padded COSE_Sign1.
export function localSigner() {
  const dir = mkdtempSync(join(tmpdir(), "oprindo-test-"));
  const run = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
  const cert = (file: string) => bytes(new X509Certificate(readFileSync(join(dir, file))).raw);
  try {
    const keyArgs = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
    run("req", "-new", "-x509", ...keyArgs, "-subj", "/O=Test/CN=Root", "-days", "2",
      "-keyout", "root.key", "-out", "root.pem", "-addext", "subjectKeyIdentifier=hash");
    run("req", "-new", ...keyArgs, "-subj", "/O=Test/CN=Leaf", "-keyout", "leaf.key", "-out", "leaf.csr");
    writeFileSync(join(dir, "ext.cnf"), "subjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid:always\n" +
      "keyUsage=digitalSignature\nextendedKeyUsage=emailProtection\n");
    run("x509", "-req", "-in", "leaf.csr", "-CA", "root.pem", "-CAkey", "root.key", "-CAcreateserial",
      "-days", "1", "-extfile", "ext.cnf", "-out", "leaf.pem");
    const key = readFileSync(join(dir, "leaf.key"));
    const headers = bytes(Buffer.concat([
      Buffer.from("a20126182182", "hex"), cert("leaf.pem"), cert("root.pem"),
    ]));
    return (claim: Buffer, reserve: number) => {
      const message = Buffer.concat([
        Buffer.from([0x84, 0x6a]), Buffer.from("Signature1"), headers, Buffer.from([0x40]), bytes(claim),
      ]);
      const sig = sign("sha256", message, { key, dsaEncoding: "ieee-p1363" });
      const prefix = Buffer.concat([Buffer.from([0xd2, 0x84]), headers, Buffer.from([0xa1, 0x63]), Buffer.from("pad")]);
      const suffix = Buffer.concat([Buffer.from([0xf6]), bytes(sig)]);
      return Buffer.concat([prefix, bytes(Buffer.alloc(reserve - prefix.length - suffix.length - 3)), suffix]);
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
