const { expect } = require("chai");
const { ethers } = require("hardhat");

const ANGRY = "ipfs://bafyangry/";
const DOTTY = "ipfs://bafydotty/";

async function deploy() {
  const [owner, buyer, stranger] = await ethers.getSigners();
  const Collection = await ethers.getContractFactory("EditionCollection");
  const collection = await Collection.deploy(
    "Cow Pie", "COWPIE", owner.address, owner.address, 500, "ipfs://bafycollection/collection.json",
  );
  return { collection, owner, buyer, stranger };
}

describe("EditionCollection", () => {
  it("mints a whole edition to the owner, one token per copy, with each copy's metadata", async () => {
    const { collection, owner } = await deploy();
    await expect(collection.mintCopies("angry-pie", 10, ANGRY, 10, owner.address))
      .to.emit(collection, "EditionCreated").withArgs("angry-pie", 10, ANGRY)
      .and.to.emit(collection, "CopiesMinted").withArgs("angry-pie", owner.address, 1, 10, 1);

    expect(await collection.totalSupply()).to.equal(10n);
    expect(await collection.ownerOf(1)).to.equal(owner.address);
    expect(await collection.tokenURI(1)).to.equal(`${ANGRY}1`);
    expect(await collection.tokenURI(10)).to.equal(`${ANGRY}10`);
    const [slug, copy, size] = await collection.editionOf(7);
    expect([slug, copy, size]).to.deep.equal(["angry-pie", 7n, 10n]);
  });

  it("keeps each edition's own size while token numbers run across the collection", async () => {
    const { collection, owner } = await deploy();
    await collection.mintCopies("angry-pie", 10, ANGRY, 10, owner.address);
    await collection.mintCopies("dotty", 3, DOTTY, 3, owner.address);

    expect(await collection.totalSupply()).to.equal(13n);
    expect(await collection.tokenURI(11)).to.equal(`${DOTTY}1`);
    const [slug, copy, size] = await collection.editionOf(13);
    expect([slug, copy, size]).to.deep.equal(["dotty", 3n, 3n]);
    const [dottySize, dottyMinted, dottyBase] = await collection.edition("dotty");
    expect([dottySize, dottyMinted, dottyBase]).to.deep.equal([3n, 3n, DOTTY]);
  });

  it("never lets an edition grow past its size, even over several mints", async () => {
    const { collection, owner } = await deploy();
    await collection.mintCopies("angry-pie", 10, ANGRY, 4, owner.address);
    await collection.mintCopies("angry-pie", 10, ANGRY, 6, owner.address);
    expect(await collection.tokenURI(10)).to.equal(`${ANGRY}10`);
    await expect(collection.mintCopies("angry-pie", 10, ANGRY, 1, owner.address))
      .to.be.revertedWithCustomError(collection, "EditionFull").withArgs(10, 10, 1);
  });

  it("refuses a later mint with a different size or metadata folder", async () => {
    const { collection, owner } = await deploy();
    await collection.mintCopies("angry-pie", 10, ANGRY, 2, owner.address);
    await expect(collection.mintCopies("angry-pie", 11, ANGRY, 1, owner.address))
      .to.be.revertedWithCustomError(collection, "EditionSizeMismatch").withArgs(10, 11);
    await expect(collection.mintCopies("angry-pie", 10, DOTTY, 1, owner.address))
      .to.be.revertedWithCustomError(collection, "BaseURIMismatch");
  });

  it("refuses bad first mints", async () => {
    const { collection, owner } = await deploy();
    await expect(collection.mintCopies("", 10, ANGRY, 1, owner.address)).to.be.revertedWithCustomError(collection, "EmptySlug");
    await expect(collection.mintCopies("angry-pie", 0, ANGRY, 1, owner.address)).to.be.revertedWithCustomError(collection, "InvalidEditionSize");
    await expect(collection.mintCopies("angry-pie", 10, "ipfs://bafyangry", 1, owner.address)).to.be.revertedWithCustomError(collection, "InvalidBaseURI");
    await expect(collection.mintCopies("angry-pie", 10, ANGRY, 0, owner.address)).to.be.revertedWithCustomError(collection, "NothingToMint");
    await expect(collection.mintCopies("angry-pie", 2, ANGRY, 3, owner.address))
      .to.be.revertedWithCustomError(collection, "EditionFull").withArgs(2, 0, 3);
  });

  it("only lets the owner mint or change settings", async () => {
    const { collection, stranger } = await deploy();
    const asStranger = collection.connect(stranger);
    await expect(asStranger.mintCopies("angry-pie", 10, ANGRY, 1, stranger.address))
      .to.be.revertedWithCustomError(collection, "OwnableUnauthorizedAccount").withArgs(stranger.address);
    await expect(asStranger.setContractURI("ipfs://evil")).to.be.revertedWithCustomError(collection, "OwnableUnauthorizedAccount");
    await expect(asStranger.setDefaultRoyalty(stranger.address, 9000)).to.be.revertedWithCustomError(collection, "OwnableUnauthorizedAccount");
  });

  it("pays creator earnings and announces itself as ERC-721 and ERC-2981", async () => {
    const { collection, owner, buyer } = await deploy();
    const [receiver, amount] = await collection.royaltyInfo(1, ethers.parseEther("1"));
    expect(receiver).to.equal(owner.address);
    expect(amount).to.equal(ethers.parseEther("0.05"));
    expect(await collection.supportsInterface("0x80ac58cd")).to.equal(true); // ERC-721
    expect(await collection.supportsInterface("0x2a55205a")).to.equal(true); // ERC-2981

    await collection.setDefaultRoyalty(buyer.address, 750);
    const [newReceiver, newAmount] = await collection.royaltyInfo(1, 10000);
    expect([newReceiver, newAmount]).to.deep.equal([buyer.address, 750n]);
  });

  it("serves and updates the collection metadata", async () => {
    const { collection } = await deploy();
    expect(await collection.contractURI()).to.equal("ipfs://bafycollection/collection.json");
    await expect(collection.setContractURI("ipfs://bafynew/collection.json")).to.emit(collection, "ContractURIUpdated");
    expect(await collection.contractURI()).to.equal("ipfs://bafynew/collection.json");
  });

  it("lets copies be sold on: a transfer moves ownership and keeps the metadata", async () => {
    const { collection, owner, buyer } = await deploy();
    await collection.mintCopies("angry-pie", 10, ANGRY, 10, owner.address);
    await collection.transferFrom(owner.address, buyer.address, 3);
    expect(await collection.ownerOf(3)).to.equal(buyer.address);
    expect(await collection.tokenURI(3)).to.equal(`${ANGRY}3`);
  });

  it("has no metadata for tokens that don't exist", async () => {
    const { collection } = await deploy();
    await expect(collection.tokenURI(1)).to.be.revertedWithCustomError(collection, "ERC721NonexistentToken").withArgs(1);
  });
});
