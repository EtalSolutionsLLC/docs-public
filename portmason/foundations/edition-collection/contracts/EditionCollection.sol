// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {ERC2981} from "@openzeppelin/contracts/token/common/ERC2981.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";

/// @title A collection of numbered editions, minted by the collection's owner.
/// @notice Each edition (one artwork, such as one Cow Pie) has a fixed number of copies, set by
/// its first mint and enforced forever: no edition can ever have more copies than it started
/// with. Every copy is its own token. A copy's metadata lives at the edition's base URI plus
/// its copy number (ipfs://<folder>/1, /2, ...), and the base URI can never change, so a
/// copy's metadata is fixed once minted. Creator earnings on resales follow ERC-2981.
contract EditionCollection is ERC721, ERC2981, Ownable {
    struct Edition {
        uint32 size;
        uint32 minted;
        string baseURI;
    }

    mapping(bytes32 editionKey => Edition) private _editions;
    mapping(bytes32 editionKey => string) private _slugs;
    mapping(uint256 tokenId => bytes32) private _editionOfToken;
    mapping(uint256 tokenId => uint32) private _copyOfToken;
    uint256 private _nextTokenId = 1;
    string private _contractURI;

    /// @notice An edition's size and metadata folder were fixed by its first mint.
    event EditionCreated(string slug, uint32 size, string baseURI);
    /// @notice Copies `firstCopy`..`lastCopy` of an edition were minted to `to`.
    event CopiesMinted(string slug, address indexed to, uint32 firstCopy, uint32 lastCopy, uint256 firstTokenId);
    /// @notice The collection-level metadata changed (ERC-7572).
    event ContractURIUpdated();

    error EmptySlug();
    error InvalidEditionSize();
    error InvalidBaseURI();
    error NothingToMint();
    error EditionSizeMismatch(uint32 recorded, uint32 given);
    error BaseURIMismatch();
    error EditionFull(uint32 size, uint32 minted, uint32 requested);
    error UnknownEdition();

    constructor(
        string memory name_,
        string memory symbol_,
        address initialOwner,
        address royaltyReceiver,
        uint96 royaltyBasisPoints,
        string memory contractURI_
    ) ERC721(name_, symbol_) Ownable(initialOwner) {
        _setDefaultRoyalty(royaltyReceiver, royaltyBasisPoints);
        _contractURI = contractURI_;
    }

    /// @notice Mints the next `count` copies of an edition to `to`. The first mint of an edition
    /// records its size and base URI; every later mint must repeat them exactly, which guards
    /// against minting copies of the wrong edition or with the wrong metadata.
    /// @param slug The edition's permanent name, such as "angry-pie".
    /// @param editionSize The edition's total number of copies.
    /// @param baseURI The metadata folder, ending in "/", such as "ipfs://<cid>/".
    /// @param count How many copies to mint now; an edition can be minted over several calls.
    /// @param to Where the copies go, normally the owner's own wallet.
    function mintCopies(string calldata slug, uint32 editionSize, string calldata baseURI, uint32 count, address to)
        external
        onlyOwner
    {
        if (bytes(slug).length == 0) revert EmptySlug();
        if (count == 0) revert NothingToMint();
        bytes32 key = keccak256(bytes(slug));
        Edition storage entry = _editions[key];

        if (entry.size == 0) {
            if (editionSize == 0) revert InvalidEditionSize();
            bytes memory uri = bytes(baseURI);
            if (uri.length == 0 || uri[uri.length - 1] != "/") revert InvalidBaseURI();
            entry.size = editionSize;
            entry.baseURI = baseURI;
            _slugs[key] = slug;
            emit EditionCreated(slug, editionSize, baseURI);
        } else {
            if (editionSize != entry.size) revert EditionSizeMismatch(entry.size, editionSize);
            if (keccak256(bytes(baseURI)) != keccak256(bytes(entry.baseURI))) revert BaseURIMismatch();
        }
        if (uint256(entry.minted) + count > entry.size) revert EditionFull(entry.size, entry.minted, count);

        uint32 firstCopy = entry.minted + 1;
        uint256 firstTokenId = _nextTokenId;
        for (uint32 i = 0; i < count; i++) {
            uint256 tokenId = _nextTokenId++;
            uint32 copy = ++entry.minted;
            _editionOfToken[tokenId] = key;
            _copyOfToken[tokenId] = copy;
            _safeMint(to, tokenId);
        }
        emit CopiesMinted(slug, to, firstCopy, entry.minted, firstTokenId);
    }

    /// @notice A copy's metadata: its edition's folder plus its copy number.
    function tokenURI(uint256 tokenId) public view override returns (string memory) {
        _requireOwned(tokenId);
        Edition storage entry = _editions[_editionOfToken[tokenId]];
        return string.concat(entry.baseURI, Strings.toString(_copyOfToken[tokenId]));
    }

    /// @notice Which edition a token belongs to, its copy number and the edition's size.
    function editionOf(uint256 tokenId) external view returns (string memory slug, uint32 copy, uint32 size) {
        _requireOwned(tokenId);
        bytes32 key = _editionOfToken[tokenId];
        return (_slugs[key], _copyOfToken[tokenId], _editions[key].size);
    }

    /// @notice An edition's size, how many copies exist and its metadata folder. A size of 0
    /// means the edition has never been minted.
    function edition(string calldata slug) external view returns (uint32 size, uint32 minted, string memory baseURI) {
        Edition storage found = _editions[keccak256(bytes(slug))];
        return (found.size, found.minted, found.baseURI);
    }

    /// @notice How many tokens exist across every edition. Tokens are never burned.
    function totalSupply() external view returns (uint256) {
        return _nextTokenId - 1;
    }

    /// @notice Collection-level metadata (name, description, image) for marketplaces (ERC-7572).
    function contractURI() external view returns (string memory) {
        return _contractURI;
    }

    function setContractURI(string calldata contractURI_) external onlyOwner {
        _contractURI = contractURI_;
        emit ContractURIUpdated();
    }

    /// @notice Changes who receives creator earnings on resales and the percentage, in basis
    /// points (500 = 5%).
    function setDefaultRoyalty(address receiver, uint96 basisPoints) external onlyOwner {
        _setDefaultRoyalty(receiver, basisPoints);
    }

    function supportsInterface(bytes4 interfaceId) public view override(ERC721, ERC2981) returns (bool) {
        return super.supportsInterface(interfaceId);
    }
}
