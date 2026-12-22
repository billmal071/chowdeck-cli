// What the npm package must and must not hold. Used by check-package.mjs and the tests.
const NEED = ["dist/cli.js", "skills/chowdeck/SKILL.md", "LICENSE", "README.md", "package.json"];

// Everything else is refused, so a stray file (a saved reply, a .env) can never be published.
// Compiled tests are dist/NAME.test.js and the fake server is in dist/testing/: neither matches.
const ALLOWED = /^(LICENSE|README\.md|package\.json|skills\/chowdeck\/SKILL\.md|dist\/[A-Za-z]+\.js)$/;

/** Problems with a list of packaged file paths; both lists are empty when it is right. */
export function problems(files) {
  return {
    missing: NEED.filter((f) => !files.includes(f)),
    extra: files.filter((f) => !ALLOWED.test(f)),
  };
}
