const { createPublicKey } = require("node:crypto");

// A single-line, operator-provided SPKI works with both Compose and dotenv.
// Never ask the remote socket to supply its own authentication key.
module.exports = function mysqlTrust(encoded = process.env.MYSQL_SERVER_PUBLIC_KEY) {
  if (!encoded) return {};
  try {
    const data = Buffer.from(encoded, "base64");
    const key = createPublicKey({ key: data, format: "der", type: "spki" });
    if (key.asymmetricKeyType === "rsa" &&
        key.export({format: "der", type: "spki"}).toString("base64") === encoded)
      return { serverPublicKey: key.export({format: "pem", type: "spki"}).toString() };
  } catch {
    // Never echo a misconfigured key in an exception.
  }
  throw new Error("Invalid MYSQL_SERVER_PUBLIC_KEY. Supply a trusted MySQL RSA public key in base64 SPKI form.");
};
