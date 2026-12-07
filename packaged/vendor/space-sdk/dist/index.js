// Packaged-build stand-in for the SDK's node-side entry
// ("@hatch/space-sdk").
//
// The real SDK entry also wires the verticals / saved-products /
// PDF / host plumbing, none of which the static packaged site (or a
// clean CI checkout) has. This stand-in re-exports the vendored
// server-contract module — the same surface packaged/src/
// spaceSdkShim.ts exposes to the bundle — plus the ready-made
// defineAction the server actions import. It is only ever resolved
// when "@hatch/space-sdk" points at this vendored copy: the GitHub
// Pages workflow's root install, and the client build's
// actionFields macro, which loads server/src/actions.ts through
// plain module resolution (bypassing the bundler seams) to read the
// action schemas. The live artifact never resolves here: the repo's
// root package.json pins the real SDK tarball on the build machine.
export * from "./server-contract.js";
import { createDefineAction } from "./server-contract.js";

export const defineAction = createDefineAction();
