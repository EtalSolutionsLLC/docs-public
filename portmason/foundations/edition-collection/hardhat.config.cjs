// Compiles and tests the collection contract. Deployment is not done from here: each collection
// is deployed and minted from its owner's own wallet, so no wallet key ever lives in a repository
// or its automation.
require("@nomicfoundation/hardhat-toolbox");

module.exports = {
  solidity: {
    version: "0.8.28",
    settings: {
      optimizer: { enabled: true, runs: 200 },
      // Base supports Cancun.
      evmVersion: "cancun",
    },
  },
  paths: {
    sources: "./contracts",
    tests: "./test",
    // Build output stays under node_modules, which git already ignores.
    cache: "./node_modules/.cache/hardhat/cache",
    artifacts: "./node_modules/.cache/hardhat/artifacts",
  },
};
