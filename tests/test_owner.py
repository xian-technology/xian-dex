"""One account owns the DEX. A genesis block can name it, and it can hand over."""

import os
from pathlib import Path

import pytest
from contracting.local import ContractingClient

ROOT = Path(__file__).resolve().parents[1]
SOURCE_ROOT = Path(os.environ.get("XIAN_DEX_SRC_DIR", ROOT / "src"))
OWNER = "a" * 64
DEPLOYER = "b" * 64
SUCCESSOR = "c" * 64
STRANGER = "d" * 64
NOT_ACCOUNTS = ["", " \t", "A" * 64, " " + "a" * 64, 7]


class Dex:
    def __init__(self, client, **constructor_args):
        for name, arguments in (("con_pairs", constructor_args), ("con_dex", {})):
            client.submit(
                (SOURCE_ROOT / f"{name}.py").read_text(),
                name=name,
                constructor_args=arguments,
                signer=DEPLOYER,
            )
        self.pairs = client.get_contract_proxy("con_pairs")
        self.router = client.get_contract_proxy("con_dex")

    def assert_owned_by(self, account):
        """The account can use the owner functions of both contracts, the others cannot."""
        for other in {OWNER, DEPLOYER, SUCCESSOR, STRANGER} - {account}:
            for call in self.owner_calls(other):
                with pytest.raises(AssertionError, match="FORBIDDEN"):
                    call()
        for call in self.owner_calls(account):
            call()

    def owner_calls(self, signer):
        trader = {"account": STRANGER, "enabled": True}
        token = {"token": "con_token", "enabled": True}
        return [
            lambda: self.pairs.enableFee(en=self.pairs.feeTo.get() is not False, signer=signer),
            lambda: self.pairs.cancel_ownership_transfer(signer=signer),
            lambda: self.router.set_zero_fee_trader(**trader, signer=signer),
            lambda: self.router.set_fee_on_transfer_token(**token, signer=signer),
        ]


@pytest.fixture
def deploy(tmp_path):
    client = ContractingClient(storage_home=tmp_path)
    client.flush()
    yield lambda **constructor_args: Dex(client, **constructor_args)
    client.flush()
    client.raw_driver._store.close()


def test_the_deployer_owns_the_dex_by_default(deploy):
    dex = deploy()
    dex.assert_owned_by(DEPLOYER)
    assert dex.pairs.feeTo.get() == DEPLOYER


def test_a_given_owner_controls_both_contracts_and_receives_the_fees(deploy):
    dex = deploy(owner_account=OWNER)
    dex.assert_owned_by(OWNER)
    assert dex.pairs.feeTo.get() == OWNER


@pytest.mark.parametrize("account", NOT_ACCOUNTS)
def test_an_owner_nobody_can_sign_for_is_refused(deploy, account):
    with pytest.raises(AssertionError):
        deploy(owner_account=account)


def test_the_owner_hands_over_once_the_successor_accepts(deploy):
    dex = deploy(owner_account=OWNER)
    assert dex.pairs.change_owner(new_owner=SUCCESSOR, signer=OWNER) == SUCCESSOR
    assert dex.pairs.get_pending_owner() == SUCCESSOR
    assert dex.pairs.owner.get() == OWNER
    assert dex.pairs.feeTo.get() == OWNER

    assert dex.pairs.accept_ownership(signer=SUCCESSOR) == SUCCESSOR

    assert dex.pairs.get_pending_owner() is None
    assert dex.pairs.feeTo.get() == SUCCESSOR
    dex.assert_owned_by(SUCCESSOR)


def test_a_handover_keeps_the_protocol_fee_off(deploy):
    dex = deploy(owner_account=OWNER)
    dex.pairs.enableFee(en=False, signer=OWNER)
    dex.pairs.change_owner(new_owner=SUCCESSOR, signer=OWNER)
    dex.pairs.accept_ownership(signer=SUCCESSOR)
    assert dex.pairs.feeTo.get() is False
    dex.pairs.enableFee(en=True, signer=SUCCESSOR)
    assert dex.pairs.feeTo.get() == SUCCESSOR


def test_only_the_owner_starts_and_only_the_successor_accepts(deploy):
    dex = deploy(owner_account=OWNER)
    with pytest.raises(AssertionError, match="FORBIDDEN"):
        dex.pairs.change_owner(new_owner=STRANGER, signer=STRANGER)
    with pytest.raises(AssertionError, match="NO_PENDING_OWNER"):
        dex.pairs.accept_ownership(signer=STRANGER)
    dex.pairs.change_owner(new_owner=SUCCESSOR, signer=OWNER)
    for account in (STRANGER, OWNER):
        with pytest.raises(AssertionError, match="FORBIDDEN"):
            dex.pairs.accept_ownership(signer=account)


def test_the_owner_can_cancel_or_replace_a_handover(deploy):
    dex = deploy(owner_account=OWNER)
    dex.pairs.change_owner(new_owner=STRANGER, signer=OWNER)
    dex.pairs.change_owner(new_owner=SUCCESSOR, signer=OWNER)
    with pytest.raises(AssertionError, match="FORBIDDEN"):
        dex.pairs.accept_ownership(signer=STRANGER)
    dex.pairs.cancel_ownership_transfer(signer=OWNER)
    with pytest.raises(AssertionError, match="NO_PENDING_OWNER"):
        dex.pairs.accept_ownership(signer=SUCCESSOR)
    dex.assert_owned_by(OWNER)


@pytest.mark.parametrize("account", [*NOT_ACCOUNTS, OWNER])
def test_a_successor_that_could_not_take_over_is_refused(deploy, account):
    dex = deploy(owner_account=OWNER)
    with pytest.raises(AssertionError):
        dex.pairs.change_owner(new_owner=account, signer=OWNER)
    assert dex.pairs.get_pending_owner() is None
