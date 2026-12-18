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

// Keep the deployed pool, including its BFT exit restriction, through the upgrade.
describe("LockingInfo L1 rewards", () => {
  async function fixture() {
    const [admin, mpc, owner, second, third, l1, l2, successor] =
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
    const pool = await ethers.getContractAt("LockingPool", poolAddress);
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
          l2,
          100,
          trimPubKeyPrefix(signers[i].signingKey.publicKey),
        );
    }
    async function reward(n: bigint) {
      const { id, endEpoch } = await pool.curBatchState();
      await pool
        .connect(mpc)
        .batchSubmitRewards(
          id + 1n,
          endEpoch + 1n,
          endEpoch + 2n,
          [signers[0].address],
          [n],
        );
    }
    await reward(25n);
    // The test bridge requires a fee. With zero ETH, any deposit reverts.
    await expect(pool.connect(owner).unlock(1, 0)).to.be.revertedWith(
      "bridge fee required",
    );
    const next = await ethers.deployContract("LockingInfo");
    await proxyAdmin.upgrade(proxy, next);
    expect(await proxyAdmin.getProxyImplementation(poolAddress)).eq(poolImpl);
    expect(await info.manager()).eq(poolAddress);
    expect(await info.owner()).eq(admin);
    expect(await info.rewardPayer()).eq(admin);
    expect(await info.totalLocked()).eq(300n);
    expect(await token.balanceOf(proxy)).eq(325n);
    expect((await pool.sequencers(1)).reward).eq(25n);
    return {
      info,
      pool,
      token,
      owner,
      second,
      l1,
      l2,
      bridge,
      next,
      reward,
      successor,
      admin,
    };
  }

  it("preserves the mainnet storage prefix and disables implementation initialization", async () => {
    const { info, next, admin } = await loadFixture(fixture);
    const name = "contracts/LockingInfo.sol:LockingInfo";
    const build = await artifacts.getBuildInfo(name);
    const contract =
      build!.output.contracts["contracts/LockingInfo.sol"].LockingInfo;
    type Entry = { label: string; slot: string; offset: number; type: string };
    const { storageLayout } = contract as typeof contract & {
      storageLayout: { storage: Entry[] };
    };
    const layout = (s: Entry[]) =>
      s.map(({ label, slot, offset, type }) => ({ label, slot, offset, type }));
    const prev = layout(legacyInfo.storageLayout.storage);
    expect(layout(storageLayout.storage).slice(0, prev.length)).deep.eq(prev);
    expect(storageLayout.storage[prev.length].slot).eq("111");
    for (const target of [info, next]) {
      await expect(
        target.initialize(admin, admin, admin, 1088),
      ).to.be.revertedWith("Initializable: contract is already initialized");
    }
  });

  it("decodes the legacy sequencer getter with the same fields as the pool ABI", async () => {
    const { pool } = await loadFixture(fixture);
    const view = await ethers.getContractAt("ILockingPoolView", pool);
    const seq = await pool.sequencers(1);
    const decoded = await view.sequencers(1);
    expect([...decoded.counters]).deep.eq(seq.slice(0, 8));
    expect(decoded.owner).eq(seq.owner);
    expect(decoded.signer).eq(seq.signer);
    expect(decoded.pubkey).eq(seq.pubkey);
    expect(decoded.rewardRecipient).eq(seq.rewardRecipient);
    expect(decoded.status).eq(seq.status);
  });

  it("requires an explicit choice by the whitelisted owner and supports restoring L2", async () => {
    const { info, pool, owner, second, l1, l2, bridge, token } =
      await loadFixture(fixture);
    expect(await info.l1RewardRecipient(1)).eq(ethers.ZeroAddress);
    await expect(
      info.connect(l1).setL1RewardRecipient(1, l1),
    ).to.be.revertedWithCustomError(info, "NotWhitelisted");
    await expect(
      info.connect(second).setL1RewardRecipient(1, l1),
    ).to.be.revertedWithCustomError(info, "NotSeqOwner");
    await expect(
      info.connect(owner).setL1RewardRecipient(0, l1),
    ).to.be.revertedWithCustomError(info, "NotSeqOwner");
    for (const invalid of [info, pool]) {
      await expect(
        info.connect(owner).setL1RewardRecipient(1, invalid),
      ).to.be.revertedWithCustomError(info, "InvalidL1Recipient");
    }
    await expect(info.connect(owner).setL1RewardRecipient(1, l1))
      .to.emit(info, "L1RewardRecipientChanged")
      .withArgs(1, owner, l1);
    expect(await info.l1RewardRecipient(2)).eq(ethers.ZeroAddress);
    await info.connect(owner).setL1RewardRecipient(1, ethers.ZeroAddress);
    await pool.connect(owner).withdrawRewards(1, 0, { value: 1 });
    expect(await bridge.l2Balances(l2)).eq(25);
    expect(await token.balanceOf(l1)).eq(0);
  });

  it("pays once on L1 and rejects ETH without consuming the pending reward", async () => {
    const { info, pool, owner, l1, bridge, token } = await loadFixture(fixture);
    await info.connect(owner).setL1RewardRecipient(1, l1);
    await expect(
      pool.connect(owner).withdrawRewards(1, 0, { value: 1 }),
    ).to.be.revertedWithCustomError(info, "UnexpectedBridgeFee");
    expect((await pool.sequencers(1)).reward).eq(25);
    await expect(pool.connect(owner).withdrawRewards(1, 200000))
      .to.emit(info, "RewardPaidOnL1")
      .withArgs(1, l1, 25)
      .and.to.emit(info, "ClaimRewards")
      .withArgs(1, l1, 25, 25);
    await pool.connect(owner).withdrawRewards(1, 0);
    expect(await token.balanceOf(l1)).eq(25);
    expect(await info.totalRewardsLiquidated()).eq(25);
    expect(await token.allowance(info, bridge)).eq(0);
    expect(await token.balanceOf(bridge)).eq(0);
    await expect(
      pool.connect(owner).unlock(1, 0, { value: 1 }),
    ).to.be.revertedWithCustomError(info, "UnexpectedBridgeFee");
    await pool.connect(owner).unlock(1, 0);
    await time.increaseTo((await pool.sequencers(1)).unlockClaimTime);
    await expect(
      pool.connect(owner).unlockClaim(1, 0, { value: 1 }),
    ).to.be.revertedWithCustomError(info, "UnexpectedBridgeFee");
    await pool.connect(owner).unlockClaim(1, 0);
    expect(await token.balanceOf(owner)).eq(100);
  });

  it("keeps the exit delay and BFT check and pays late rewards to the L1 payee", async () => {
    const { info, pool, owner, second, l1, token, bridge, reward } =
      await loadFixture(fixture);
    await info.connect(owner).setL1RewardRecipient(1, l1);
    await pool.connect(owner).unlock(1, 0);
    expect(await token.balanceOf(owner)).eq(0);
    expect(await token.balanceOf(l1)).eq(25);
    await expect(pool.connect(second).unlock(2, 0)).to.be.revertedWith(
      "BFT restriction",
    );
    await expect(pool.connect(owner).unlockClaim(1, 0)).to.be.revertedWith(
      "Not allowed to cliam",
    );
    await reward(9n);
    await time.increaseTo((await pool.sequencers(1)).unlockClaimTime);
    await expect(pool.connect(owner).unlockClaim(1, 0))
      .to.emit(info, "ClaimRewards")
      .withArgs(1, l1, 9, 34);
    expect(await token.balanceOf(owner)).eq(100);
    expect(await token.balanceOf(l1)).eq(34);
    expect(await token.balanceOf(info)).eq(200);
    expect(await info.totalLocked()).eq(200);
    expect(await info.l1RewardRecipient(1)).eq(ethers.ZeroAddress);
    expect(await token.balanceOf(bridge)).eq(0);
    await expect(pool.connect(owner).unlockClaim(1, 0)).to.be.reverted;
  });

  it("honors the owner's chosen payee on forceUnlock", async () => {
    const { info, pool, owner, l1, token } = await loadFixture(fixture);
    await info.connect(owner).setL1RewardRecipient(1, l1);
    await pool.forceUnlock(1, 0);
    expect(await token.balanceOf(l1)).eq(25);
    expect(await token.balanceOf(owner)).eq(0);
  });

  it("preserves the L1 payee on forceUnlock after whitelist removal", async () => {
    const { info, pool, admin, owner, l1, token, bridge } =
      await loadFixture(fixture);
    await info.connect(owner).setL1RewardRecipient(1, l1);
    await pool.connect(admin).setWhitelist(owner, false);
    expect(await pool.whitelist(owner)).eq(false);
    for (const payee of [ethers.ZeroAddress, owner.address]) {
      await expect(
        info.connect(owner).setL1RewardRecipient(1, payee),
      ).to.be.revertedWithCustomError(info, "NotWhitelisted");
    }
    expect(await info.l1RewardRecipient(1)).eq(l1.address);
    await expect(pool.connect(admin).forceUnlock(1, 0))
      .to.emit(info, "RewardPaidOnL1")
      .withArgs(1, l1, 25);
    const seq = await pool.sequencers(1);
    expect(seq.status).eq(1);
    expect(seq.reward).eq(0);
    expect(await token.balanceOf(l1)).eq(25);
    expect(await token.balanceOf(bridge)).eq(0);

    await time.increaseTo(seq.unlockClaimTime);
    await expect(
      pool.connect(owner).unlockClaim(1, 0),
    ).to.be.revertedWithCustomError(pool, "NotWhitelisted");
    await pool.connect(admin).setWhitelist(owner, true);
    await pool.connect(owner).unlockClaim(1, 0);
    expect(await token.balanceOf(owner)).eq(100);
  });

  it("rejects ETH on forceUnlock with an L1 payee even without rewards", async () => {
    const { info, pool, second, l1 } = await loadFixture(fixture);
    await info.connect(second).setL1RewardRecipient(2, l1);
    expect((await pool.sequencers(2)).reward).eq(0);
    await expect(
      pool.forceUnlock(2, 0, { value: 1 }),
    ).to.be.revertedWithCustomError(info, "UnexpectedBridgeFee");
    await pool.forceUnlock(2, 0);
    expect((await pool.sequencers(2)).status).eq(1);
  });

  it("allows opting in while inactive for rewards credited after exit", async () => {
    const { info, pool, owner, l1, l2, token, bridge, reward } =
      await loadFixture(fixture);
    await pool.connect(owner).unlock(1, 0, { value: 1 });
    expect(await bridge.l2Balances(l2)).eq(25);
    await reward(7n);
    await info.connect(owner).setL1RewardRecipient(1, l1);
    await time.increaseTo((await pool.sequencers(1)).unlockClaimTime);
    await pool.connect(owner).unlockClaim(1, 0);
    expect(await token.balanceOf(l1)).eq(7);
    expect(await token.balanceOf(owner)).eq(100);
    expect(await bridge.l2Balances(l2)).eq(25);
    expect(await info.totalRewardsLiquidated()).eq(32);
    await expect(
      info.connect(owner).setL1RewardRecipient(1, l1),
    ).to.be.revertedWithCustomError(info, "NotSeqOwner");
  });

  it("preserves the pool's original nonzero recipient requirement", async () => {
    const { info, pool, successor, token, l1, l2 } = await loadFixture(fixture);
    const signer = ethers.Wallet.createRandom();
    await pool.setWhitelist(successor, true);
    await token.transfer(successor, 10);
    await token.connect(successor).approve(info, 10);
    await pool
      .connect(successor)
      .lockFor(
        signer.address,
        10,
        trimPubKeyPrefix(signer.signingKey.publicKey),
      );
    await info.connect(successor).setL1RewardRecipient(4, l1);
    await expect(
      pool.connect(successor).unlock(4, 0),
    ).to.be.revertedWithCustomError(pool, "NoRewardRecipient");
    await expect(pool.forceUnlock(4, 0)).to.be.revertedWithCustomError(
      pool,
      "NoRewardRecipient",
    );
    await pool.connect(successor).setSequencerRewardRecipient(4, l2);
    await pool.connect(successor).unlock(4, 0);
    expect((await pool.sequencers(4)).status).eq(1);
  });

  it("ignores a previous owner's L1 choice after ownership changes", async () => {
    const { info, pool, owner, successor, l1, token } =
      await loadFixture(fixture);
    await info.connect(owner).setL1RewardRecipient(1, l1);
    await pool.setWhitelist(successor, true);
    await pool.connect(owner).setSequencerOwner(1, successor);
    expect(await info.l1RewardRecipient(1)).eq(ethers.ZeroAddress);
    await expect(
      info.connect(owner).setL1RewardRecipient(1, l1),
    ).to.be.revertedWithCustomError(info, "NotSeqOwner");
    await expect(pool.connect(successor).unlock(1, 0)).to.be.revertedWith(
      "bridge fee required",
    );
    await info.connect(successor).setL1RewardRecipient(1, successor);
    await pool.connect(successor).unlock(1, 0);
    expect(await token.balanceOf(successor)).eq(25);
    expect(await token.balanceOf(l1)).eq(0);
  });

  it("keeps each node's L1 payee when the legacy pool indexes another node for the same owner", async () => {
    const { info, pool, owner, second, l1, successor, token, bridge, reward } =
      await loadFixture(fixture);
    await info.connect(owner).setL1RewardRecipient(1, l1);
    await pool.connect(second).setSequencerOwner(2, owner);
    expect((await pool.sequencers(1)).owner).eq(owner.address);
    expect(await pool.seqOwners(owner)).eq(2);
    await info.connect(owner).setL1RewardRecipient(2, successor);
    expect(await info.l1RewardRecipient(1)).eq(l1.address);
    expect(await info.l1RewardRecipient(2)).eq(successor.address);
    await expect(
      info.connect(second).setL1RewardRecipient(2, second),
    ).to.be.revertedWithCustomError(info, "NotSeqOwner");
    await pool.connect(owner).withdrawRewards(1, 0);
    expect(await token.balanceOf(l1)).eq(25);
    await reward(5n);
    await pool.connect(owner).unlock(1, 0);
    expect(await token.balanceOf(l1)).eq(30);
    await reward(7n);
    await time.increaseTo((await pool.sequencers(1)).unlockClaimTime);
    await pool.connect(owner).unlockClaim(1, 0);
    expect(await token.balanceOf(l1)).eq(37);
    expect(await token.balanceOf(owner)).eq(100);
    expect(await pool.seqOwners(owner)).eq(0);
    expect(await info.l1RewardRecipient(2)).eq(successor.address);
    await info.connect(owner).setL1RewardRecipient(2, l1);
    expect(await info.l1RewardRecipient(2)).eq(l1.address);
    expect(await token.balanceOf(bridge)).eq(0);
  });

  it("allows an unindexed owner to configure active and exiting nodes but never a finalized node", async () => {
    const { info, pool, owner, second, l1, successor, token, reward } =
      await loadFixture(fixture);
    await pool.connect(second).setSequencerOwner(2, owner);
    await pool.connect(owner).setSequencerOwner(2, second);
    expect(await pool.seqOwners(owner)).eq(0);
    expect((await pool.sequencers(1)).owner).eq(owner.address);
    await pool.setWhitelist(owner, false);
    await expect(
      info.connect(owner).setL1RewardRecipient(1, l1),
    ).to.be.revertedWithCustomError(info, "NotWhitelisted");
    await pool.setWhitelist(owner, true);
    await info.connect(owner).setL1RewardRecipient(1, l1);
    await pool.forceUnlock(1, 0);
    expect(await token.balanceOf(l1)).eq(25);
    await info.connect(owner).setL1RewardRecipient(1, successor);
    await reward(9n);
    await time.increaseTo((await pool.sequencers(1)).unlockClaimTime);
    await pool.connect(owner).unlockClaim(1, 0);
    expect(await token.balanceOf(successor)).eq(9);
    expect((await pool.sequencers(1)).owner).eq(owner.address);
    expect(await info.l1RewardRecipient(1)).eq(ethers.ZeroAddress);
    await expect(
      info.connect(owner).setL1RewardRecipient(1, l1),
    ).to.be.revertedWithCustomError(info, "NotSeqOwner");
    await expect(
      info.connect(owner).setL1RewardRecipient(999, l1),
    ).to.be.revertedWithCustomError(info, "NotSeqOwner");
  });
});
