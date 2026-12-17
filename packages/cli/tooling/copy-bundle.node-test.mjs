import assert from "node:assert/strict";
import test from "node:test";

import { shouldIncludeApiDistPath, shouldIncludeApiSrcPath } from "./copy-bundle.mjs";

test("includes only runtime-required api src files in the CLI bundle", () => {
  const root = "/repo/packages/api/src";

  assert.equal(shouldIncludeApiSrcPath(root, `${root}/migrations`, true), true);
  assert.equal(
    shouldIncludeApiSrcPath(root, `${root}/migrations/20260401000000_init.ts`, false),
    true,
  );
  assert.equal(shouldIncludeApiSrcPath(root, `${root}/application`, true), true);
  assert.equal(shouldIncludeApiSrcPath(root, `${root}/application/token`, true), true);
  assert.equal(
    shouldIncludeApiSrcPath(root, `${root}/application/token/token.entity.json`, false),
    true,
  );
  assert.equal(
    shouldIncludeApiSrcPath(root, `${root}/application/token/token.model.ts`, false),
    true,
  );
  assert.equal(
    shouldIncludeApiSrcPath(root, `${root}/application/qgrid/qgrid.frame.ts`, false),
    true,
  );

  assert.equal(shouldIncludeApiSrcPath(root, `${root}/utils`, true), false);
  assert.equal(shouldIncludeApiSrcPath(root, `${root}/testing`, true), false);
  assert.equal(
    shouldIncludeApiSrcPath(root, `${root}/application/qgrid/qgrid.frame.test.ts`, false),
    false,
  );
  assert.equal(
    shouldIncludeApiSrcPath(root, `${root}/application/qgrid/qgrid.types.ts`, false),
    false,
  );
  assert.equal(shouldIncludeApiSrcPath(root, `${root}/sonamu.config.ts`, false), false);
});

test("excludes test harness artifacts from bundled api dist", () => {
  const root = "/repo/packages/api/dist";

  assert.equal(shouldIncludeApiDistPath(root, `${root}/index.js`, false), true);
  assert.equal(shouldIncludeApiDistPath(root, `${root}/migrations/20260401_init.js`, false), true);
  assert.equal(shouldIncludeApiDistPath(root, `${root}/testing`, true), false);
  assert.equal(shouldIncludeApiDistPath(root, `${root}/testing/fixture.js`, false), false);
  assert.equal(shouldIncludeApiDistPath(root, `${root}/utils/foo.test.js`, false), false);
});
