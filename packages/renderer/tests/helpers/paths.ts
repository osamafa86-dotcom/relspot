import path from "node:path";

const here = import.meta.dirname;

export const repoRoot = path.resolve(here, "../../../..");
/** Templates the render tests draw with. */
export const fixtures = path.resolve(here, "../fixtures/templates");
/** Valid and broken template folders for the catalog tests. */
export const catalogFixtures = path.resolve(here, "../fixtures/catalog");
export const repoTemplates = path.join(repoRoot, "templates");
export const repoBrand = path.join(repoRoot, "brand");
export const repoShared = path.join(repoTemplates, "_shared");
