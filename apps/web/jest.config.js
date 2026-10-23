const nextJest = require("next/jest");

const createJestConfig = nextJest({ dir: "./" });

/** @type {import('jest').Config} */
const config = {
  testEnvironment: "jsdom",
  // Above `asyncUtilTimeout` (5 s, jest.setup.ts), so a slow wait is reported
  // as the wait it was rather than as a test that "exceeded timeout".
  testTimeout: 15_000,
  setupFilesAfterEnv: ["<rootDir>/jest.setup.ts"],
  moduleNameMapper: {
    "^@/(.*)$": "<rootDir>/$1",
    "^@sms/types/(.*)$": "<rootDir>/../../packages/types/src/$1",
    "^@sms/types$": "<rootDir>/../../packages/types/src/index.ts",
    "^@sms/tokens$": "<rootDir>/../../packages/tokens/src/index.ts",
  },
};

module.exports = createJestConfig(config);
