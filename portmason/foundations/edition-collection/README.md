# Edition collection contract

`contracts/EditionCollection.sol` is a collection of numbered NFT editions on an EVM chain
(built for Base), minted by the collection's owner and sold afterwards, for example by listing
the tokens on OpenSea.

- One contract per collection. Each collection's website deploys its own copy with its own
  name and symbol, such as "My Collection" / "MYCOL".
- An edition is one artwork with a fixed number of copies. Its first mint records the size and
  the metadata folder; the contract refuses ever to mint more copies than that, so the edition
  size can be checked on-chain.
- Every copy is its own ERC-721 token. Its metadata is the edition's folder plus its copy
  number (`ipfs://<folder>/1`, `/2`, ...), and the folder can never change.
- Creator earnings on resales follow ERC-2981 and can be changed by the owner.
- `contractURI()` points marketplaces at the collection's own name, description and image.

Built on OpenZeppelin Contracts 5.

## Working on it

```bash
npm install --package-lock=true
npm test
```

## Deploying and minting

Done from the owner's own wallet, never from automation, so no wallet key is ever stored in a
repository or a build. Measured gas: deployment about 1.9M, a 10-copy edition about 0.9M.
