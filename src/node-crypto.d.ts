// Provided by the nodejs_compat flag. The project doesn't pull in Node's types for one helper.
declare module "node:crypto" {
  export function createHash(algorithm: string): {
    update(data: string): { digest(encoding: "hex"): string };
  };
}
