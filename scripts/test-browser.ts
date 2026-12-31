/** `pnpm test:browser`: a build, then the browser tests on it. Offline, like the release check it is part of. */
process.argv.push("--only", "build", "browser");
void import("./check-release");
