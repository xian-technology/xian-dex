"""A network can deploy the DEX in its genesis block, where the system deploys it."""

import os
from pathlib import Path

import pytest
from contracting.local import ContractingClient

ROOT = Path(__file__).resolve().parents[1]
SOURCE_ROOT = Path(os.environ.get("XIAN_DEX_SRC_DIR", ROOT / "src"))
OWNER = "a" * 64
DEPLOYER = "b" * 64
OWNER_CALLS = {
    "con_pairs": ("enableFee", {"en": False}),
    "con_dex": ("set_zero_fee_trader", {"account": "c" * 64, "enabled": True}),
}


@pytest.fixture
def deploy(tmp_path):
    client = ContractingClient(storage_home=tmp_path)
    client.flush()

    def run(name, **constructor_args):
        client.submit(
            (SOURCE_ROOT / f"{name}.py").read_text(),
            name=name,
            constructor_args=constructor_args,
            signer=DEPLOYER,
        )
        return client.get_contract_proxy(name)

    yield run
    client.flush()
    client.raw_driver._store.close()


@pytest.mark.parametrize("name", OWNER_CALLS)
def test_the_deployer_owns_the_contract_by_default(deploy, name):
    contract = deploy(name)
    function, arguments = OWNER_CALLS[name]
    getattr(contract, function)(**arguments, signer=DEPLOYER)


@pytest.mark.parametrize("name", OWNER_CALLS)
def test_a_given_owner_controls_the_contract_and_the_deployer_does_not(deploy, name):
    contract = deploy(name, owner_account=OWNER)
    function, arguments = OWNER_CALLS[name]
    with pytest.raises(AssertionError, match="FORBIDDEN"):
        getattr(contract, function)(**arguments, signer=DEPLOYER)
    getattr(contract, function)(**arguments, signer=OWNER)


def test_protocol_fees_go_to_the_given_owner(deploy):
    assert deploy("con_pairs", owner_account=OWNER).feeTo.get() == OWNER


@pytest.mark.parametrize("name", OWNER_CALLS)
@pytest.mark.parametrize("owner", ["", "A" * 64, " " + "a" * 64, 7])
def test_an_owner_nobody_can_sign_for_is_refused(deploy, name, owner):
    with pytest.raises(AssertionError):
        deploy(name, owner_account=owner)
