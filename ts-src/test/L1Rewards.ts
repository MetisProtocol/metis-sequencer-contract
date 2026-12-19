import { expect } from "chai";
import type { InterfaceAbi } from "ethers";
import { ethers, artifacts } from "hardhat";
import {
  loadFixture,
  time,
} from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { trimPubKeyPrefix } from "../utils/params";
import adminArtifact from "../../deployments/mainnet/DefaultProxyAdmin.json";
import proxyArtifact from "../../deployments/mainnet/LockingInfo_Proxy.json";
import legacyInfo from "../../deployments/mainnet/LockingInfo_Implementation.json";
import legacyPool from "../../deployments/mainnet/LockingPool_Implementation.json";

// Start with the deployed Ethereum implementations behind transparent proxies.
describe("Forced exits on Ethereum", () => {
  async function legacyFixture() {
    const [admin, mpc, owner, second, third, l2, successor] =
      await ethers.getSigners();
    const deploy = async (
      artifact: { abi: InterfaceAbi; bytecode: string },
      ...args: unknown[]
    ) => {
      const factory = new ethers.ContractFactory(
        artifact.abi,
        artifact.bytecode,
        admin,
      );
      return (await factory.deploy(...args)).getAddress();
    };
    const proxyAdmin = new ethers.Contract(
      await deploy(adminArtifact, admin.address),
      adminArtifact.abi,
      admin,
    );
    const token = await ethers.deployContract("TestERC20", [1000000n]);
    const bridge = await ethers.deployContract("TestBridge");
    const infoImpl = await deploy(legacyInfo);
    const poolImpl = await deploy(legacyPool);
    const proxy = await deploy(
      proxyArtifact,
      infoImpl,
      proxyAdmin,
      new ethers.Interface(legacyInfo.abi).encodeFunctionData("initialize", [
        await bridge.getAddress(),
        await token.getAddress(),
        ethers.ZeroAddress,
        1088,
      ]),
    );
    const poolAddress = await deploy(
      proxyArtifact,
      poolImpl,
      proxyAdmin,
      new ethers.Interface(legacyPool.abi).encodeFunctionData("initialize", [
        proxy,
      ]),
    );
    const info = await ethers.getContractAt("LockingInfo", proxy);
    const pool = await ethers.getContractAt("MainnetLockingPool", poolAddress);
    await info.initManager(poolAddress);
    await info.setMinLock(1);
    await info.setRewardPayer(admin);
    await pool.updateMpc(mpc);
    await pool.updateBlockReward(1);
    await token.approve(proxy, ethers.MaxUint256);
    const signers = [owner, second, third].map(() =>
      ethers.Wallet.createRandom(),
    );
    for (const [i, account] of [owner, second, third].entries()) {
      await pool.setWhitelist(account, true);
      await token.transfer(account, 100);
      await token.connect(account).approve(proxy, 100);
      await pool
        .connect(account)
        .lockWithRewardRecipient(
          signers[i].address,
          i === 2 ? ethers.ZeroAddress : l2,
          100,
          trimPubKeyPrefix(signers[i].signingKey.publicKey),
        );
    }
    async function reward(n: bigint, idToReward = 1) {
      const { id, endEpoch } = await pool.curBatchState();
      await pool
        .connect(mpc)
        .batchSubmitRewards(
          id + 1n,
          endEpoch + 1n,
          endEpoch + 2n,
          [signers[idToReward - 1].address],
          [n],
        );
    }
    await reward(25n);
    // The test bridge requires a fee. With zero ETH, any deposit reverts.
    await expect(pool.connect(owner).unlock(1, 0)).to.be.revertedWith(
      "bridge fee required",
    );
    const nextInfo = await ethers.deployContract("LockingInfo");
    const nextPool = await ethers.deployContract("MainnetLockingPool");
    const upgradeInfo = () => proxyAdmin.upgrade(proxy, nextInfo);
    const upgradePool = () => proxyAdmin.upgrade(poolAddress, nextPool);
    return {
      info,
      pool,
      token,
      owner,
      second,
      third,
      l2,
      bridge,
      reward,
      successor,
      admin,
      nextInfo,
      nextPool,
      upgradeInfo,
      upgradePool,
    };
  }

  async function fixture() {
    const f = await legacyFixture();
    await f.upgradeInfo();
    await f.upgradePool();
    return f;
  }

  it("preserves the deployed layouts and locks both implementations", async () => {
    const { info, pool, nextInfo, nextPool, admin } =
      await loadFixture(fixture);
    expect(ethers.keccak256(legacyInfo.deployedBytecode)).eq(
      "0xcaab14c1f1463be2200ec09cf8b66ee1844bece6f5b7af5460dbd6c89ba7b462",
    );
    expect(ethers.keccak256(legacyPool.deployedBytecode)).eq(
      "0x1753b2c6d09b65f97461a3685192c297d9dcf46cf625033b2c38108cec64d128",
    );
    type Entry = { label: string; slot: string; offset: number; type: string };
    type Layout = {
      storage: Entry[];
      types: Record<
        string,
        { label: string; numberOfBytes: string; members?: Entry[] }
      >;
    };
    // Resolve compiler-generated type IDs, including the structs inside mappings.
    const fields = (layout: Layout, entries: Entry[]) =>
      entries.map(({ label, slot, offset, type }) => {
        const t = layout.types[type];
        return [label, slot, offset, t.label, t.numberOfBytes];
      });
    const structs = (layout: Layout) =>
      Object.values(layout.types)
        .filter((t) => t.members)
        .map((t) => [t.label, fields(layout, t.members!)]);
    for (const [name, legacy] of [
      ["LockingInfo", legacyInfo],
      ["MainnetLockingPool", legacyPool],
    ] as const) {
      const file = "contracts/" + name + ".sol";
      const build = await artifacts.getBuildInfo(file + ":" + name);
      const contract = build!.output.contracts[file][name];
      const { storageLayout: current } = contract as typeof contract & {
        storageLayout: Layout;
      };
      const old = legacy.storageLayout;
      expect(
        fields(current, current.storage.slice(0, old.storage.length)),
      ).deep.eq(fields(old, old.storage));
      expect(structs(current)).deep.eq(structs(old));
      const added = fields(current, current.storage.slice(old.storage.length));
      if (name === "LockingInfo") {
        expect(added).deep.eq([
          ["isForcedExit", "111", 0, "mapping(uint256 => bool)", "32"],
        ]);
      } else {
        expect(added).deep.eq([]);
      }
    }
    for (const target of [info, nextInfo]) {
      await expect(
        target.initialize(admin, admin, admin, 1088),
      ).to.be.revertedWith("Initializable: contract is already initialized");
    }
    for (const target of [pool, nextPool]) {
      await expect(target.initialize(info)).to.be.revertedWith(
        "Initializable: contract is already initialized",
      );
    }
    expect(await info.manager()).eq(pool);
    expect(await pool.escrow()).eq(info);
    expect(await pool.owner()).eq(admin);
    expect(await info.owner()).eq(admin);
    expect(await info.rewardPayer()).eq(admin);
    expect(info.interface.hasFunction("setL1RewardRecipient")).eq(false);
    expect(info.interface.hasFunction("l1RewardRecipient")).eq(false);
  });

  it("pays only the owner and settles late rewards on L1 after the delay", async () => {
    const { info, pool, owner, second, l2, bridge, token, reward } =
      await loadFixture(fixture);
    await expect(pool.forceUnlock(1, 200000))
      .to.emit(info, "RewardPaidOnL1")
      .withArgs(1, owner, 25)
      .and.to.emit(info, "ClaimRewards")
      .withArgs(1, owner, 25, 25)
      .and.to.emit(info, "UnlockInit");
    const seq = await pool.sequencers(1);
    expect(seq.status).eq(1);
    expect(seq.reward).eq(0);
    expect(seq.amount).eq(100);
    expect(seq.rewardRecipient).eq(l2);
    expect(seq.unlockClaimTime - seq.deactivationTime).eq(21 * 86400);
    expect(await info.isForcedExit(1)).eq(true);
    expect(await info.totalLocked()).eq(300);
    expect(await token.balanceOf(owner)).eq(25);
    expect(await token.balanceOf(l2)).eq(0);
    await expect(pool.forceUnlock(1, 0)).to.be.revertedWithCustomError(
      pool,
      "SeqNotActive",
    );
    await expect(
      pool.connect(owner).withdrawRewards(1, 0),
    ).to.be.revertedWithCustomError(pool, "SeqNotActive");
    await expect(pool.connect(owner).unlockClaim(1, 0)).to.be.revertedWith(
      "Not allowed to cliam",
    );
    await reward(9n);
    await time.increaseTo(seq.unlockClaimTime);
    await expect(
      pool.connect(second).unlockClaim(1, 0),
    ).to.be.revertedWithCustomError(pool, "NotSeqOwner");
    await expect(pool.connect(owner).unlockClaim(1, 0))
      .to.emit(info, "RewardPaidOnL1")
      .withArgs(1, owner, 9)
      .and.to.emit(info, "ClaimRewards")
      .withArgs(1, owner, 9, 34)
      .and.to.emit(info, "Unlocked")
      .withArgs(owner, 1, 100, 200);
    expect(await token.balanceOf(owner)).eq(134);
    expect(await info.totalLocked()).eq(200);
    expect(await info.totalRewardsLiquidated()).eq(34);
    expect(await token.balanceOf(info)).eq(200);
    expect(await token.balanceOf(bridge)).eq(0);
    expect(await token.allowance(info, bridge)).eq(0);
    expect(await info.isForcedExit(1)).eq(false);
    await expect(pool.connect(owner).unlockClaim(1, 0)).to.be.reverted;
  });

  it("allows a missing L2 recipient only for forced exits, including late rewards", async () => {
    const { info, pool, third, token, reward } = await loadFixture(fixture);
    await reward(5n, 3);
    for (const call of ["unlock", "withdrawRewards"] as const) {
      await expect(
        pool.connect(third)[call](3, 0),
      ).to.be.revertedWithCustomError(pool, "NoRewardRecipient");
    }
    await pool.forceUnlock(3, 0);
    expect(await token.balanceOf(third)).eq(5);
    const seq = await pool.sequencers(3);
    expect(seq.rewardRecipient).eq(ethers.ZeroAddress);
    await reward(7n, 3);
    await time.increaseTo(seq.unlockClaimTime);
    await pool.connect(third).unlockClaim(3, 0);
    expect(await token.balanceOf(third)).eq(112);
    expect(await info.isForcedExit(3)).eq(false);
  });

  it("records an initially zero reward and enforces the original claim whitelist", async () => {
    const { info, pool, third, token, reward } = await loadFixture(fixture);
    await pool.setWhitelist(third, false);
    await expect(pool.forceUnlock(3, 0))
      .to.emit(info, "ClaimRewards")
      .withArgs(3, third, 0, 0);
    expect(await info.isForcedExit(3)).eq(true);
    await reward(2n, 3);
    await time.increaseTo((await pool.sequencers(3)).unlockClaimTime);
    await expect(
      pool.connect(third).unlockClaim(3, 0),
    ).to.be.revertedWithCustomError(pool, "NotWhitelisted");
    await pool.setWhitelist(third, true);
    await pool.connect(third).unlockClaim(3, 0);
    expect(await token.balanceOf(third)).eq(102);
  });

  it("rejects bridge fees at both stages without consuming rewards or principal", async () => {
    const { info, pool, owner, token } = await loadFixture(fixture);
    for (const id of [1, 2]) {
      await expect(
        pool.forceUnlock(id, 0, { value: 1 }),
      ).to.be.revertedWithCustomError(info, "UnexpectedBridgeFee");
      expect(await info.isForcedExit(id)).eq(false);
      expect((await pool.sequencers(id)).status).eq(2);
    }
    expect((await pool.sequencers(1)).reward).eq(25);
    await pool.forceUnlock(1, 0);
    await time.increaseTo((await pool.sequencers(1)).unlockClaimTime);
    await expect(
      pool.connect(owner).unlockClaim(1, 0, { value: 1 }),
    ).to.be.revertedWithCustomError(info, "UnexpectedBridgeFee");
    expect(await info.isForcedExit(1)).eq(true);
    expect(await info.totalLocked()).eq(300);
    await pool.connect(owner).unlockClaim(1, 0);
    expect(await token.balanceOf(owner)).eq(125);
  });

  it("allows only the pool admin to force an exit and only the pool to mark it", async () => {
    const { info, pool, owner } = await loadFixture(fixture);
    await expect(pool.connect(owner).forceUnlock(1, 0)).to.be.revertedWith(
      "Ownable: caller is not the owner",
    );
    const seq = await pool.sequencers(1);
    const data = info.interface.encodeFunctionData("initializeForcedUnlock", [
      1,
      25,
      seq,
    ]);
    await expect(owner.sendTransaction({ to: info, data })).to.be.revertedWith(
      "Not manager",
    );
    expect(await info.isForcedExit(1)).eq(false);
  });

  it("preserves mainnet owner-transfer checks and resolves the owner per node", async () => {
    const { pool, owner, second, token, successor } =
      await loadFixture(fixture);
    await pool.setWhitelist(owner, false);
    await expect(
      pool.connect(owner).setSequencerOwner(1, successor),
    ).to.be.revertedWithCustomError(pool, "NotWhitelisted");
    await pool.setWhitelist(owner, true);
    await pool.connect(owner).setSequencerOwner(1, second);
    await pool.connect(second).setSequencerOwner(2, successor);
    expect(await pool.seqOwners(second)).eq(0);
    await pool.forceUnlock(1, 0);
    expect(await token.balanceOf(second)).eq(25);
    expect(await token.balanceOf(owner)).eq(0);
    expect(await token.balanceOf(successor)).eq(0);
  });

  it("keeps normal withdrawals, voluntary exits and their late rewards on L2", async () => {
    const { info, pool, owner, second, l2, token, bridge, reward } =
      await loadFixture(fixture);
    await expect(pool.connect(owner).withdrawRewards(1, 0)).to.be.revertedWith(
      "bridge fee required",
    );
    await pool.connect(owner).withdrawRewards(1, 0, { value: 1 });
    await reward(8n);
    await expect(pool.connect(owner).unlock(1, 0)).to.be.revertedWith(
      "bridge fee required",
    );
    await pool.connect(owner).unlock(1, 0, { value: 1 });
    expect(await info.isForcedExit(1)).eq(false);
    await expect(pool.connect(second).unlock(2, 0)).to.be.revertedWith(
      "BFT restriction",
    );
    await pool.forceUnlock(2, 0);
    await reward(6n);
    await time.increaseTo((await pool.sequencers(1)).unlockClaimTime);
    await expect(pool.connect(owner).unlockClaim(1, 0)).to.be.revertedWith(
      "bridge fee required",
    );
    await pool.connect(owner).unlockClaim(1, 0, { value: 1 });
    expect(await bridge.l2Balances(l2)).eq(39);
    expect(await token.balanceOf(owner)).eq(100);
    expect(await info.totalRewardsLiquidated()).eq(39);
    expect(await info.isForcedExit(2)).eq(true);
  });

  it("keeps pending exits from before both upgrades on the legacy bridge route", async () => {
    const {
      info,
      pool,
      upgradeInfo,
      upgradePool,
      owner,
      l2,
      reward,
      bridge,
      token,
    } = await loadFixture(legacyFixture);
    await pool.forceUnlock(1, 0, { value: 1 });
    const { unlockClaimTime } = await pool.sequencers(1);
    await upgradeInfo();
    await upgradePool();
    expect(await info.isForcedExit(1)).eq(false);
    await reward(9n);
    await time.increaseTo(unlockClaimTime);
    await expect(pool.connect(owner).unlockClaim(1, 0)).to.be.revertedWith(
      "bridge fee required",
    );
    await pool.connect(owner).unlockClaim(1, 0, { value: 1 });
    expect(await token.balanceOf(owner)).eq(100);
    expect(await bridge.l2Balances(l2)).eq(34);
  });

  it("keeps the old pool compatible between the two upgrades", async () => {
    const { info, pool, upgradeInfo, upgradePool, owner, l2, reward, bridge } =
      await loadFixture(legacyFixture);
    await upgradeInfo();
    await expect(pool.forceUnlock(1, 0)).to.be.revertedWith(
      "bridge fee required",
    );
    await pool.forceUnlock(1, 0, { value: 1 });
    await upgradePool();
    expect(await info.isForcedExit(1)).eq(false);
    await reward(9n);
    await time.increaseTo((await pool.sequencers(1)).unlockClaimTime);
    await pool.connect(owner).unlockClaim(1, 0, { value: 1 });
    expect(await bridge.l2Balances(l2)).eq(34);
  });
});
