import { generateKeyPairSync } from "node:crypto";
import { expect, it } from "vitest";
import mysqlTrust from "../src/config/mysql-trust.cjs";

it("accepts only the configured public SPKI and keeps automatic key retrieval off", () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {modulusLength:2048});
  const value = publicKey.export({type:"spki",format:"der"}).toString("base64");
  expect(mysqlTrust("")).toEqual({});
  expect(mysqlTrust(value)).toEqual({serverPublicKey:publicKey.export({type:"spki",format:"pem"})});
  for (const bad of ["invalid",value+"!",privateKey.export({type:"pkcs8",format:"der"}).toString("base64")])
    expect(()=>mysqlTrust(bad)).toThrow(/Invalid MYSQL_SERVER_PUBLIC_KEY/);
});
