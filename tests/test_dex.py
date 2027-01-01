import os
import tempfile
import unittest
from pathlib import Path

from contracting.local import ContractingClient
from xian_runtime_types.decimal import ContractingDecimal
from xian_runtime_types.time import Datetime

ROOT = Path(__file__).resolve().parents[1]
WORKSPACE_ROOT = Path(
    os.environ.get("XIAN_WORKSPACE_ROOT", ROOT.parent)
).expanduser()
XIAN_CONTRACTS_ROOT = Path(
    os.environ.get(
        "XIAN_CONTRACTS_ROOT",
        WORKSPACE_ROOT / "xian-contracts" / "contracts",
    )
).expanduser()
DEX_SOURCE_ROOT = Path(os.environ.get("XIAN_DEX_SRC_DIR", ROOT / "src"))
DEX_PAIRS_PATH = DEX_SOURCE_ROOT / "con_pairs.py"
DEX_ROUTER_PATH = DEX_SOURCE_ROOT / "con_dex.py"
LP_TOKEN_PATH = DEX_SOURCE_ROOT / "con_lp_token.py"
XSC001_PATH = XIAN_CONTRACTS_ROOT / "xsc001" / "src" / "con_xsc001.py"
PLAIN_TOKEN = """
balances = Hash(default_value=0)
approved = Hash(default_value=0)

@construct
def seed():
    balances[ctx.caller] = 100000000

@export
def transfer(amount: decimal, to: str):
    assert amount > 0
    assert balances[ctx.caller] >= amount
    balances[ctx.caller] -= amount
    balances[to] += amount

@export
def approve(amount: decimal, to: str):
    assert amount >= 0
    approved[ctx.caller, to] = amount

@export
def transfer_from(amount: decimal, to: str, main_account: str):
    assert amount > 0
    assert approved[main_account, ctx.caller] >= amount
    assert balances[main_account] >= amount
    approved[main_account, ctx.caller] -= amount
    balances[main_account] -= amount
    balances[to] += amount

@export
def balance_of(address: str):
    return balances[address]
"""

TAXED_TOKEN = """
balances = Hash(default_value=0)
approved = Hash(default_value=0)

FEE_RATE = 0.05

@construct
def seed():
    balances[ctx.caller] = 100000000

def apply_transfer(amount: decimal, src: str, to: str):
    assert amount > 0
    assert balances[src] >= amount
    fee = amount * FEE_RATE
    received = amount - fee
    balances[src] -= amount
    balances[to] += received
    return received

@export
def transfer(amount: decimal, to: str):
    return apply_transfer(amount, ctx.caller, to)

@export
def approve(amount: decimal, to: str):
    assert amount >= 0
    approved[ctx.caller, to] = amount

@export
def transfer_from(amount: decimal, to: str, main_account: str):
    assert approved[main_account, ctx.caller] >= amount
    approved[main_account, ctx.caller] -= amount
    return apply_transfer(amount, main_account, to)

@export
def balance_of(address: str):
    return balances[address]
"""

# Takes its fee only on the way into or out of the pools, once that is switched on.
LATE_FEE_TOKEN = TAXED_TOKEN.replace(
    "    fee = amount * FEE_RATE\n",
    """    charged = (sides["in"] and to == "con_pairs") or (sides["out"] and src == "con_pairs")
    fee = amount * FEE_RATE if charged else 0
""",
) + """
sides = Hash(default_value=False)

@export
def charge(side: str):
    sides[side] = True
"""

# Gives away an account's XIAN as soon as the pools ask for a balance after a swap.
DRAINING_TOKEN = PLAIN_TOKEN.replace(
    "    return balances[address]\n",
    """    account = drained.get()
    if account and currency.balance_of(address=account) > 0:
        currency.transfer_from(
            amount=currency.balance_of(address=account), to="sys", main_account=account
        )
    return balances[address]
""",
).replace("balances = ", "import currency\n\ndrained = Variable()\nbalances = ", 1) + """
@export
def drain(account: str):
    drained.set(account)
"""

ZK_REGISTRY_STUB = """
@export
def get_vk_info(vk_id: str):
    return None
"""

MALICIOUS_LP_TOKEN = """
balances = Hash(default_value=0)
approvals = Hash(default_value=0)
metadata = Hash()

@construct
def seed():
    metadata["token_name"] = "Malicious LP"
    metadata["token_symbol"] = "MAL-LP"
    metadata["token_logo_url"] = ""
    metadata["token_logo_svg"] = ""
    metadata["token_website"] = ""
    metadata["precision"] = 8
    metadata["total_supply"] = 0

@export
def change_metadata(key: str, value: Any):
    metadata[key] = value

@export
def get_metadata():
    return {
        "token_name": metadata["token_name"],
        "token_symbol": metadata["token_symbol"],
        "token_logo_url": metadata["token_logo_url"],
        "token_logo_svg": metadata["token_logo_svg"],
        "token_website": metadata["token_website"],
        "precision": metadata["precision"],
        "total_supply": metadata["total_supply"],
    }

@export
def balance_of(address: str):
    if address == "con_pairs":
        return 100000000
    return balances[address]

@export
def transfer(amount: decimal, to: str):
    assert amount > 0
    assert balances[ctx.caller] >= amount
    balances[ctx.caller] -= amount
    balances[to] += amount

@export
def approve(amount: decimal, to: str):
    assert amount >= 0
    approvals[ctx.caller, to] = amount

@export
def transfer_from(amount: decimal, to: str, main_account: str):
    return True

@export
def mint(amount: decimal, to: str):
    assert amount > 0
    balances[to] += amount
    metadata["total_supply"] += amount

@export
def burn(amount: decimal):
    return True
"""


class TestDexRouter(unittest.TestCase):
    def setUp(self):
        self._storage_home = tempfile.TemporaryDirectory()
        self.client = ContractingClient(storage_home=Path(self._storage_home.name))
        self.client.flush()

        with DEX_PAIRS_PATH.open() as f:
            self.client.submit(f.read(), name="con_pairs")
        with DEX_ROUTER_PATH.open() as f:
            self.client.submit(f.read(), name="con_dex")

        self.client.submit(PLAIN_TOKEN, name="currency")
        self.client.submit(PLAIN_TOKEN, name="con_plain_mid")
        self.client.submit(PLAIN_TOKEN, name="con_plain_out")
        self.client.submit(TAXED_TOKEN, name="con_tax_token")

        self.pairs = self.client.get_contract_proxy("con_pairs")
        self.dex = self.client.get_contract_proxy("con_dex")
        self.currency = self.client.get_contract_proxy("currency")
        self.plain_mid = self.client.get_contract_proxy("con_plain_mid")
        self.plain_out = self.client.get_contract_proxy("con_plain_out")
        self.tax = self.client.get_contract_proxy("con_tax_token")

        self.operator = "sys"
        self.lp = "a" * 64
        self.trader = "b" * 64
        self.market_maker = "c" * 64
        self.now = Datetime(2026, 1, 1)
        self.deadline = Datetime(2026, 1, 2)
        self.lp_token_count = 0

        for account in (self.lp, self.trader, self.market_maker):
            self.currency.transfer(
                amount=5000, to=account, signer=self.operator
            )
            self.plain_mid.transfer(
                amount=5000, to=account, signer=self.operator
            )
            self.plain_out.transfer(
                amount=5000, to=account, signer=self.operator
            )
            self.tax.transfer(amount=5000, to=account, signer=self.operator)
            self.currency.approve(amount=5000, to="con_dex", signer=account)
            self.plain_mid.approve(amount=5000, to="con_dex", signer=account)
            self.plain_out.approve(amount=5000, to="con_dex", signer=account)
            self.tax.approve(amount=5000, to="con_dex", signer=account)

    def tearDown(self):
        try:
            self.client.flush()
        finally:
            self.client.raw_driver._store.close()
            self._storage_home.cleanup()

    def assertAmountEqual(self, actual, expected):
        actual_value = ContractingDecimal(str(actual))
        expected_value = ContractingDecimal(str(expected))
        difference = actual_value - expected_value
        if difference < 0:
            difference = -difference
        self.assertLessEqual(difference, ContractingDecimal("0.00001"))

    def reserve_product(self, pair):
        reserve0, reserve1, _ = self.pairs.getReserves(
            pair=pair,
            signer=self.operator,
        )
        return ContractingDecimal(str(reserve0)) * ContractingDecimal(
            str(reserve1)
        )

    def submit_lp_token(
        self,
        name=None,
        token_name="Currency / Tax LP",
        token_symbol="CUR-TAX-LP",
    ):
        if name is None:
            self.lp_token_count += 1
            name = f"con_lp_test_{self.lp_token_count}"
        with LP_TOKEN_PATH.open() as f:
            self.client.submit(
                f.read(),
                name=name,
                constructor_args={
                    "token_name": token_name,
                    "token_symbol": token_symbol,
                    "operator_address": self.operator,
                    "minter_address": "con_pairs",
                },
                signer=self.operator,
        )
        return self.client.get_contract_proxy(name)

    def submit_malicious_lp_token(self, name="con_lp_malicious"):
        self.client.submit(
            MALICIOUS_LP_TOKEN,
            name=name,
            signer=self.operator,
        )
        return self.client.get_contract_proxy(name)

    def create_pair(self, tokenA, tokenB, lp_token_name=None):
        if lp_token_name is None:
            self.lp_token_count += 1
            lp_token_name = f"con_lp_pair_{self.lp_token_count}"
        lp_token = self.submit_lp_token(name=lp_token_name)
        token0, token1 = sorted((tokenA, tokenB))
        self.pairs.registerLpToken(
            tokenA=token0,
            tokenB=token1,
            lpToken=lp_token_name,
            signer=self.operator,
        )
        pair = self.pairs.createPair(
            tokenA=token0,
            tokenB=token1,
            signer=self.operator,
        )
        return pair, lp_token, lp_token_name

    def bootstrap_pair(self):
        pair_id, lp_token, _ = self.create_pair(
            "con_tax_token",
            "currency",
            "con_lp_currency_tax",
        )
        return lp_token, pair_id

    def bootstrap_integer_pair(self):
        self.client.submit(
            PLAIN_TOKEN + '\n@export\ndef get_metadata():\n    return {"precision": 0}\n',
            name="con_integer",
        )
        token = self.client.get_contract_proxy("con_integer")
        for account in (self.lp, self.trader):
            token.transfer(amount=5000, to=account)
            token.approve(amount=5000, to="con_dex", signer=account)
        pair, lp_token, _ = self.create_pair("con_integer", "currency")
        added = self.dex.addLiquidity(
            tokenA="con_integer",
            tokenB="currency",
            amountADesired=1000,
            amountBDesired=1000,
            amountAMin=1000,
            amountBMin=1000,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )
        return token, pair, lp_token, added[2]

    def test_swaps_reject_blank_destinations_even_when_the_output_token_accepts_them(self):
        token, pair, _, _ = self.bootstrap_integer_pair()
        before = self.pairs.getReserves(pair=pair)
        with self.assertRaisesRegex(AssertionError, "INVALID_ACCOUNT"):
            self.swap("swapExactTokenForToken", "currency", pair, to=" \t")
        self.assertEqual(self.pairs.getReserves(pair=pair), before)
        self.assertEqual(token.balance_of(address=" \t"), 0)

    def test_blank_liquidity_recipient_cannot_lock_deposits(self):
        token, pair, _, _ = self.bootstrap_integer_pair()
        before = token.balance_of(address=self.lp)
        reserves = self.pairs.getReserves(pair=pair)
        with self.assertRaisesRegex(AssertionError, "INVALID_ACCOUNT"):
            self.dex.addLiquidity(
                tokenA="con_integer",
                tokenB="currency",
                amountADesired=100,
                amountBDesired=100,
                amountAMin=0,
                amountBMin=0,
                to=" \t",
                deadline=self.deadline,
                signer=self.lp,
                environment={"now": self.now},
            )
        self.assertEqual(self.pairs.getReserves(pair=pair), reserves)
        self.assertEqual(token.balance_of(address=self.lp), before)

    def test_withdrawing_to_a_blank_destination_preserves_lp_balance(self):
        _, _, lp_token, liquidity = self.bootstrap_integer_pair()
        lp_token.approve(amount=liquidity, to="con_dex", signer=self.lp)
        with self.assertRaisesRegex(AssertionError, "INVALID_ACCOUNT"):
            self.dex.removeLiquidity(
                tokenA="con_integer",
                tokenB="currency",
                liquidity=liquidity,
                amountAMin=0,
                amountBMin=0,
                to=" \t",
                deadline=self.deadline,
                signer=self.lp,
                environment={"now": self.now},
            )
        self.assertEqual(lp_token.balance_of(address=self.lp), liquidity)

    def test_pool_snapshot_keeps_reserves_and_lp_supply_together(self):
        _, pair, _, _ = self.bootstrap_integer_pair()
        snapshot = self.pairs.getPoolSnapshot(pair=pair)
        reserve0, reserve1, timestamp = self.pairs.getReserves(pair=pair)
        self.assertEqual((snapshot["token0"], snapshot["token1"]), ("con_integer", "currency"))
        self.assertEqual(
            (snapshot["reserve0"], snapshot["reserve1"], snapshot["blockTimestampLast"]),
            (reserve0, reserve1, timestamp),
        )
        self.assertEqual(snapshot["totalSupply"], 1000)
        self.assertIsNotNone(snapshot["creationTime"])
        self.assertIsNone(self.pairs.getPoolSnapshot(pair=pair + 1))

    def test_pool_snapshot_prices_a_withdrawal_after_trading(self):
        pair, lp_token, _ = self.create_pair("con_plain_mid", "currency")
        self.deposit(("con_plain_mid", "currency"), (1000, 1000), self.lp)
        lp_token.approve(amount=200, to="con_dex", signer=self.lp)

        def pending():
            supply = self.pairs.getPoolSnapshot(pair=pair)["totalSupply"]
            return supply - lp_token.get_metadata()["total_supply"]

        for protocol_fee in (True, False):
            with self.subTest(protocol_fee=protocol_fee):
                self.pairs.enableFee(en=protocol_fee, signer=self.operator)
                self.assertEqual(pending(), 0)
                # Settle the fee baseline, then earn fees that are not minted yet.
                self.deposit(("con_plain_mid", "currency"), (100, 100), self.lp)
                for source in ("currency", "con_plain_mid") * 4:
                    self.swap("swapExactTokenForToken", source, pair, amount=300)

                pool = self.pairs.getPoolSnapshot(pair=pair)
                self.assertEqual(pending() > 0, protocol_fee)
                received = self.dex.removeLiquidity(
                    tokenA="con_plain_mid",
                    tokenB="currency",
                    liquidity=100,
                    amountAMin=0,
                    amountBMin=0,
                    to=self.lp,
                    deadline=self.deadline,
                    signer=self.lp,
                    environment={"now": self.now},
                )

                for paid, reserve in zip(received, ("reserve0", "reserve1")):
                    self.assertAmountEqual(paid, 100 * pool[reserve] / pool["totalSupply"])
                self.swap("swapExactTokenForToken", "currency", pair)

    def test_all_swap_routes_preserve_fractional_minimum_for_integer_output(self):
        token, pair, _, _ = self.bootstrap_integer_pair()
        bridge, _, _ = self.create_pair("con_plain_mid", "currency")
        self.dex.addLiquidity(
            tokenA="con_plain_mid",
            tokenB="currency",
            amountADesired=1000,
            amountBDesired=1000,
            amountAMin=1000,
            amountBMin=1000,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )
        before = token.balance_of(address=self.trader)
        reserves = self.pairs.getReserves(pair=pair)
        bridge_reserves = self.pairs.getReserves(pair=bridge)
        for method, route, source in (
            ("swapExactTokenForToken", {"pair": pair}, "currency"),
            ("swapExactTokenForTokenSupportingFeeOnTransferTokens", {"pair": pair}, "currency"),
            ("swapExactTokensForTokens", {"path": [bridge, pair]}, "con_plain_mid"),
            (
                "swapExactTokensForTokensSupportingFeeOnTransferTokens",
                {"path": [bridge, pair]},
                "con_plain_mid",
            ),
        ):
            with self.subTest(method=method):
                with self.assertRaisesRegex(AssertionError, "INSUFFICIENT_OUTPUT_AMOUNT"):
                    getattr(self.dex, method)(
                        amountIn=2,
                        amountOutMin=ContractingDecimal("1.5"),
                        src=source,
                        to=self.trader,
                        deadline=self.deadline,
                        signer=self.trader,
                        environment={"now": self.now},
                        **route,
                    )
                self.assertEqual(token.balance_of(address=self.trader), before)
                self.assertEqual(self.pairs.getReserves(pair=pair), reserves)
                self.assertEqual(self.pairs.getReserves(pair=bridge), bridge_reserves)

    def test_add_liquidity_preserves_fractional_minimum_for_integer_token(self):
        token, _, _, _ = self.bootstrap_integer_pair()
        before = token.balance_of(address=self.lp)
        with self.assertRaisesRegex(AssertionError, "INSUFFICIENT_A_AMOUNT"):
            self.dex.addLiquidity(
                tokenA="con_integer",
                tokenB="currency",
                amountADesired=10,
                amountBDesired=10,
                amountAMin=ContractingDecimal("10.5"),
                amountBMin=10,
                to=self.lp,
                deadline=self.deadline,
                signer=self.lp,
                environment={"now": self.now},
            )
        self.assertEqual(token.balance_of(address=self.lp), before)

    def test_remove_liquidity_preserves_fractional_minimum_for_integer_token(self):
        _, _, lp_token, liquidity = self.bootstrap_integer_pair()
        lp_token.approve(amount=liquidity, to="con_dex", signer=self.lp)
        before = lp_token.balance_of(address=self.lp)
        with self.assertRaisesRegex(AssertionError, "INSUFFICIENT_A_AMOUNT"):
            self.dex.removeLiquidity(
                tokenA="con_integer",
                tokenB="currency",
                liquidity=liquidity,
                amountAMin=ContractingDecimal("999.5"),
                amountBMin=0,
                to=self.lp,
                deadline=self.deadline,
                signer=self.lp,
                environment={"now": self.now},
            )
        self.assertEqual(lp_token.balance_of(address=self.lp), before)

    def test_plain_swap_checks_actual_recipient_minimum(self):
        _, pair = self.bootstrap_pair()
        added = self.dex.addLiquidity(
            tokenA="currency",
            tokenB="con_tax_token",
            amountADesired=1000,
            amountBDesired=1000,
            amountAMin=1000,
            amountBMin=950,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )
        gross = self.dex.getAmountOut(amountIn=100, reserveIn=added[0], reserveOut=added[1])
        before = self.tax.balance_of(address=self.trader)
        reserves = self.pairs.getReserves(pair=pair)
        for method, route in (
            (self.dex.swapExactTokenForToken, {"pair": pair}),
            (self.dex.swapExactTokensForTokens, {"path": [pair]}),
        ):
            with self.assertRaisesRegex(AssertionError, "INSUFFICIENT_OUTPUT_AMOUNT"):
                method(
                    amountIn=100,
                    amountOutMin=gross,
                    src="currency",
                    to=self.trader,
                    deadline=self.deadline,
                    signer=self.trader,
                    environment={"now": self.now},
                    **route,
                )
            self.assertEqual(self.tax.balance_of(address=self.trader), before)
            self.assertEqual(self.pairs.getReserves(pair=pair), reserves)

    def test_supporting_fee_swap_rejects_empty_path(self):
        with self.assertRaisesRegex(AssertionError, "INVALID_PATH"):
            self.dex.swapExactTokensForTokensSupportingFeeOnTransferTokens(
                amountIn=100,
                amountOutMin=0,
                path=[],
                src="currency",
                to=self.trader,
                deadline=self.deadline,
                signer=self.trader,
                environment={"now": self.now},
            )

    @unittest.skipUnless(
        XSC001_PATH.exists(),
        f"missing sibling xian-contracts XSC001 fixture: {XSC001_PATH}",
    )
    def test_bound_lp_token_is_xsc001_and_receives_minted_liquidity(self):
        with XSC001_PATH.open() as f:
            self.client.submit(f.read(), name="con_xsc001")
        lp_token, pair_id = self.bootstrap_pair()

        self.assertTrue(
            self.client.get_contract_proxy("con_xsc001").is_XSC001(
                contract="con_lp_currency_tax",
                signer=self.operator,
            )
        )
        self.assertEqual(
            self.pairs.lpTokenFor(pair=pair_id, signer=self.operator),
            "con_lp_currency_tax",
        )

        added = self.dex.addLiquidity(
            tokenA="currency",
            tokenB="con_tax_token",
            amountADesired=1000,
            amountBDesired=1000,
            amountAMin=900,
            amountBMin=900,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )
        liquidity = added[2]

        self.assertAmountEqual(
            lp_token.balance_of(address=self.lp, signer=self.operator),
            liquidity,
        )

        pair_supply = self.client.get_var(
            "con_pairs", "pairs", [pair_id, "totalSupply"]
        )
        metadata = lp_token.get_metadata(signer=self.operator)
        self.assertAmountEqual(metadata["total_supply"], pair_supply)

    def test_add_liquidity_can_auto_create_pair_with_standard_lp_token(self):
        lp_token = self.submit_lp_token(
            name="con_lp_auto",
            token_name="Auto LP",
            token_symbol="AUTO-LP",
        )
        self.pairs.registerLpToken(
            tokenA="currency",
            tokenB="con_tax_token",
            lpToken="con_lp_auto",
            signer=self.operator,
        )

        added = self.dex.addLiquidity(
            tokenA="currency",
            tokenB="con_tax_token",
            amountADesired=1000,
            amountBDesired=1000,
            amountAMin=900,
            amountBMin=900,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )
        pair_id = self.pairs.pairFor(
            tokenA="currency",
            tokenB="con_tax_token",
            signer=self.operator,
        )

        self.assertEqual(
            self.pairs.lpTokenFor(pair=pair_id, signer=self.operator),
            "con_lp_auto",
        )
        self.assertAmountEqual(
            lp_token.balance_of(address=self.lp, signer=self.operator),
            added[2],
        )

    def test_add_liquidity_requires_registered_lp_token_for_new_pair(self):
        self.submit_lp_token(name="con_lp_unregistered")
        with self.assertRaisesRegex(
            AssertionError, "SNAKX: LP_TOKEN_NOT_REGISTERED"
        ):
            self.dex.addLiquidity(
                tokenA="currency",
                tokenB="con_plain_mid",
                amountADesired=1000,
                amountBDesired=1000,
                amountAMin=1000,
                amountBMin=1000,
                to=self.lp,
                deadline=self.deadline,
                lpToken="con_lp_unregistered",
                signer=self.lp,
                environment={"now": self.now},
            )

    def test_register_lp_token_is_owner_only(self):
        self.submit_lp_token(name="con_lp_owner_only")

        with self.assertRaisesRegex(AssertionError, "SNAKX: FORBIDDEN"):
            self.pairs.registerLpToken(
                tokenA="currency",
                tokenB="con_tax_token",
                lpToken="con_lp_owner_only",
                signer=self.trader,
            )

        self.assertIsNone(
            self.pairs.registeredLpTokenFor(
                tokenA="currency",
                tokenB="con_tax_token",
                signer=self.operator,
            )
        )

    def test_owner_can_register_only_the_known_lp_token(self):
        """With any other LP token the owner could take or lock what a new pool receives."""
        template = LP_TOKEN_PATH.read_text()
        only_minter = 'assert ctx.caller == minter.get(), "Only minter can mint tokens."'
        self.assertIn(only_minter, template)
        second_minter = template.replace(
            only_minter, f'assert ctx.caller in (minter.get(), "{self.trader}"), "No."'
        )
        for name, source, options in (
            ("con_lp_second_minter", second_minter, {}),
            ("con_lp_foreign_minter", template, {"constructor_args": {"minter_address": self.trader}}),
            # Only con_pairs could call it, so nobody could redeem.
            ("con_lp_locked", template, {"owner": "con_pairs"}),
            ("con_lp_no_token", "@export\ndef mint():\n    return 1\n", {}),
            ("con_lp_missing", None, {}),
        ):
            with self.subTest(lp_token=name):
                if source is not None:
                    self.client.submit(source, name=name, signer=self.operator, **options)
                with self.assertRaisesRegex(AssertionError, "SNAKX: INVALID_LP_TOKEN"):
                    self.pairs.registerLpToken(
                        tokenA="currency",
                        tokenB="con_tax_token",
                        lpToken=name,
                        signer=self.operator,
                    )
                self.assertIsNone(
                    self.pairs.registeredLpTokenFor(tokenA="currency", tokenB="con_tax_token")
                )

    def test_comments_and_layout_of_the_lp_token_do_not_matter(self):
        source = "# My pool\n" + LP_TOKEN_PATH.read_text().replace("\n\n\n", "\n\n")
        self.client.submit(source, name="con_lp_commented", signer=self.operator)
        self.assertEqual(
            self.pairs.registerLpToken(
                tokenA="currency",
                tokenB="con_tax_token",
                lpToken="con_lp_commented",
                signer=self.operator,
            ),
            "con_lp_commented",
        )

    def test_create_pair_rejects_unregistered_malicious_lp_token(self):
        self.submit_malicious_lp_token()

        with self.assertRaisesRegex(
            AssertionError, "SNAKX: LP_TOKEN_NOT_REGISTERED"
        ):
            self.pairs.createPair(
                tokenA="con_tax_token",
                tokenB="currency",
                lpToken="con_lp_malicious",
                signer=self.trader,
            )

        self.assertIsNone(
            self.pairs.pairFor(
                tokenA="currency",
                tokenB="con_tax_token",
                signer=self.operator,
            )
        )

    def test_create_pair_rejects_malicious_lp_after_canonical_registration(self):
        self.submit_lp_token(name="con_lp_canonical")
        self.submit_malicious_lp_token()
        self.pairs.registerLpToken(
            tokenA="currency",
            tokenB="con_tax_token",
            lpToken="con_lp_canonical",
            signer=self.operator,
        )

        with self.assertRaisesRegex(AssertionError, "SNAKX: LP_TOKEN_MISMATCH"):
            self.pairs.createPair(
                tokenA="con_tax_token",
                tokenB="currency",
                lpToken="con_lp_malicious",
                signer=self.trader,
            )

        pair_id = self.pairs.createPair(
            tokenA="con_tax_token",
            tokenB="currency",
            signer=self.trader,
        )
        self.assertEqual(
            self.pairs.lpTokenFor(pair=pair_id, signer=self.operator),
            "con_lp_canonical",
        )

    def test_registered_lp_token_cannot_become_pair_token(self):
        self.create_pair("con_plain_mid", "currency", "con_lp_mid_currency")
        self.create_pair("con_plain_out", "currency", "con_zz_out_currency")
        self.submit_lp_token(name="con_lp_nested")

        # The LP token sorts first in one candidate pair and second in the other.
        for lp_token, other in (
            ("con_lp_mid_currency", "currency"),
            ("con_zz_out_currency", "con_plain_mid"),
        ):
            with self.subTest(lp_token=lp_token):
                with self.assertRaisesRegex(AssertionError, "SNAKX: LP_TOKEN_AS_PAIR_TOKEN"):
                    self.pairs.registerLpToken(
                        tokenA=lp_token,
                        tokenB=other,
                        lpToken="con_lp_nested",
                        signer=self.operator,
                    )

                self.assertIsNone(
                    self.pairs.registeredLpTokenFor(
                        tokenA=lp_token,
                        tokenB=other,
                        signer=self.operator,
                    )
                )

    def test_planned_pair_token_cannot_be_created_after_lp_registration(self):
        self.submit_lp_token(name="con_lp_dual_use")
        self.submit_lp_token(name="con_lp_planned")
        self.pairs.registerLpToken(
            tokenA="con_lp_dual_use",
            tokenB="currency",
            lpToken="con_lp_planned",
            signer=self.operator,
        )
        self.pairs.registerLpToken(
            tokenA="con_plain_mid",
            tokenB="currency",
            lpToken="con_lp_dual_use",
            signer=self.operator,
        )

        with self.assertRaisesRegex(AssertionError, "SNAKX: LP_TOKEN_AS_PAIR_TOKEN"):
            self.pairs.createPair(
                tokenA="con_lp_dual_use",
                tokenB="currency",
                signer=self.operator,
            )

    def test_pair_token_cannot_be_registered_as_lp_token(self):
        # One LP-shaped token trades as token0, the other as token1.
        self.submit_lp_token(name="con_lp_traded")
        self.create_pair("con_lp_traded", "currency")
        self.submit_lp_token(name="con_zz_traded")
        self.create_pair("con_plain_mid", "con_zz_traded")

        for traded in ("con_lp_traded", "con_zz_traded"):
            with self.subTest(traded=traded):
                with self.assertRaisesRegex(AssertionError, "SNAKX: PAIR_TOKEN_AS_LP_TOKEN"):
                    self.pairs.registerLpToken(
                        tokenA="con_plain_out",
                        tokenB="currency",
                        lpToken=traded,
                        signer=self.operator,
                    )

                self.assertIsNone(
                    self.pairs.registeredLpTokenFor(
                        tokenA="con_plain_out",
                        tokenB="currency",
                        signer=self.operator,
                    )
                )

    def test_standard_lp_transfer_and_remove_liquidity_use_token_allowance(
        self,
    ):
        lp_token, pair_id = self.bootstrap_pair()
        added = self.dex.addLiquidity(
            tokenA="currency",
            tokenB="con_tax_token",
            amountADesired=1000,
            amountBDesired=1000,
            amountAMin=900,
            amountBMin=900,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )
        moved = added[2] / 2

        lp_token.transfer(amount=moved, to=self.trader, signer=self.lp)
        self.assertAmountEqual(
            lp_token.balance_of(address=self.trader, signer=self.operator),
            moved,
        )

        with self.assertRaises(AssertionError):
            self.dex.removeLiquidity(
                tokenA="currency",
                tokenB="con_tax_token",
                liquidity=moved,
                amountAMin=1,
                amountBMin=1,
                to=self.trader,
                deadline=self.deadline,
                signer=self.trader,
                environment={"now": self.now},
            )

        lp_token.approve(amount=moved, to="con_dex", signer=self.trader)
        currency_before = self.currency.balance_of(
            address=self.trader, signer=self.operator
        )
        tax_before = self.tax.balance_of(
            address=self.trader, signer=self.operator
        )

        removed = self.dex.removeLiquidity(
            tokenA="currency",
            tokenB="con_tax_token",
            liquidity=moved,
            amountAMin=1,
            amountBMin=1,
            to=self.trader,
            deadline=self.deadline,
            signer=self.trader,
            environment={"now": self.now},
        )

        self.assertAmountEqual(
            lp_token.balance_of(address=self.trader, signer=self.operator),
            0,
        )
        self.assertAmountEqual(
            lp_token.allowance(
                owner=self.trader,
                spender="con_dex",
                signer=self.operator,
            ),
            0,
        )
        self.assertAmountEqual(
            self.currency.balance_of(address=self.trader, signer=self.operator)
            - currency_before,
            removed[0],
        )
        self.assertAmountEqual(
            self.tax.balance_of(address=self.trader, signer=self.operator)
            - tax_before,
            removed[1],
        )
        self.assertGreater(removed[0], ContractingDecimal("0"))
        self.assertGreater(removed[1], ContractingDecimal("0"))

        self.assertAmountEqual(
            lp_token.balance_of(address="con_pairs", signer=self.operator),
            0,
        )
        self.assertEqual(
            self.pairs.lpTokenFor(pair=pair_id, signer=self.operator),
            "con_lp_currency_tax",
        )

    def test_add_liquidity_uses_caller_order_and_actual_received_amounts(self):
        lp_token, pair_id = self.bootstrap_pair()

        with self.assertRaises(AssertionError):
            self.dex.addLiquidity(
                tokenA="currency",
                tokenB="con_tax_token",
                amountADesired=1000,
                amountBDesired=1000,
                amountAMin=1000,
                amountBMin=990,
                to=self.lp,
                deadline=self.deadline,
                signer=self.lp,
                environment={"now": self.now},
            )

        added = self.dex.addLiquidity(
            tokenA="currency",
            tokenB="con_tax_token",
            amountADesired=1000,
            amountBDesired=1000,
            amountAMin=900,
            amountBMin=900,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )

        self.assertAmountEqual(added[0], "1000")
        self.assertAmountEqual(added[1], "950")

        reserves = self.pairs.getReserves(pair=pair_id, signer=self.operator)
        self.assertAmountEqual(reserves[0], "950")
        self.assertAmountEqual(reserves[1], "1000")

    def deposit(self, token, amount, account, minimum=0):
        """Offer amount of token and more currency-side token than the pool can use."""
        return self.dex.addLiquidity(
            tokenA=token[0],
            tokenB=token[1],
            amountADesired=amount[0],
            amountBDesired=amount[1],
            amountAMin=minimum,
            amountBMin=minimum,
            to=account,
            deadline=self.deadline,
            signer=account,
            environment={"now": self.now},
        )

    def pool_with_fee_token(self, other):
        pair_id, lp_token, _ = self.create_pair("con_tax_token", other)
        self.deposit(("con_tax_token", other), (1000, 1000), self.lp)
        return pair_id, lp_token

    def pool_value(self, pair_id, lp_token, account):
        """What the liquidity of account is worth, per side of the pool."""
        pool = self.pairs.getPoolSnapshot(pair=pair_id)
        share = lp_token.balance_of(address=account) / pool["totalSupply"]
        return pool["reserve0"] * share, pool["reserve1"] * share

    def test_deposit_with_a_fee_token_keeps_its_value(self):
        # The fee token is token0 of the first pool and token1 of the second.
        for other, fee_side in (("currency", 0), ("con_plain_mid", 1)):
            with self.subTest(other=other):
                pair_id, lp_token = self.pool_with_fee_token(other)
                before = self.pool_value(pair_id, lp_token, self.lp)

                taxed, plain, _ = self.deposit(
                    ("con_tax_token", other), (95, 100), self.trader
                )

                # 95 of the fee token arrive as 90.25, which match 95 of the other.
                self.assertAmountEqual(taxed, "90.25")
                self.assertAmountEqual(plain, "95")
                own = self.pool_value(pair_id, lp_token, self.trader)
                self.assertAlmostEqual(own[fee_side], taxed, places=20)
                self.assertAlmostEqual(own[1 - fee_side], plain, places=20)
                after = self.pool_value(pair_id, lp_token, self.lp)
                for old, new in zip(before, after):
                    self.assertAlmostEqual(old, new, places=20)

    def test_deposit_minimum_covers_the_side_that_follows_the_fee_token(self):
        self.pool_with_fee_token("currency")
        balance = self.currency.balance_of(address=self.trader, signer=self.operator)

        with self.assertRaisesRegex(AssertionError, "INSUFFICIENT_B_AMOUNT"):
            self.dex.addLiquidity(
                tokenA="con_tax_token",
                tokenB="currency",
                amountADesired=95,
                amountBDesired=100,
                amountAMin=0,
                amountBMin=96,
                to=self.trader,
                deadline=self.deadline,
                signer=self.trader,
                environment={"now": self.now},
            )

        self.assertAmountEqual(
            self.currency.balance_of(address=self.trader, signer=self.operator), balance
        )

    def test_deposit_of_two_fee_tokens_sends_both_sides_in_full(self):
        self.client.submit(TAXED_TOKEN, name="con_tax_two")
        second = self.client.get_contract_proxy("con_tax_two")
        for account in (self.lp, self.trader):
            second.transfer(amount=5000, to=account, signer=self.operator)
            second.approve(amount=5000, to="con_dex", signer=account)
        self.pool_with_fee_token("con_tax_two")

        taxed, other, _ = self.deposit(
            ("con_tax_token", "con_tax_two"), (100, 100), self.trader
        )

        self.assertAmountEqual(taxed, "95")
        self.assertAmountEqual(other, "95")

    def test_remove_liquidity_uses_actual_received_amounts(self):
        lp_token, pair_id = self.bootstrap_pair()
        added = self.dex.addLiquidity(
            tokenA="currency",
            tokenB="con_tax_token",
            amountADesired=1000,
            amountBDesired=1000,
            amountAMin=900,
            amountBMin=900,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )
        liquidity = added[2]
        lp_token.approve(amount=liquidity, to="con_dex", signer=self.lp)

        with self.assertRaises(AssertionError):
            self.dex.removeLiquidity(
                tokenA="currency",
                tokenB="con_tax_token",
                liquidity=liquidity,
                amountAMin=1,
                amountBMin=940,
                to=self.lp,
                deadline=self.deadline,
                signer=self.lp,
                environment={"now": self.now},
            )

        lp_token.approve(amount=liquidity, to="con_dex", signer=self.lp)

        currency_before = self.currency.balance_of(
            address=self.lp, signer=self.operator
        )
        tax_before = self.tax.balance_of(address=self.lp, signer=self.operator)
        removed = self.dex.removeLiquidity(
            tokenA="currency",
            tokenB="con_tax_token",
            liquidity=liquidity,
            amountAMin=1,
            amountBMin=1,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )

        currency_delta = (
            self.currency.balance_of(address=self.lp, signer=self.operator)
            - currency_before
        )
        tax_delta = (
            self.tax.balance_of(address=self.lp, signer=self.operator)
            - tax_before
        )
        self.assertAmountEqual(removed[0], currency_delta)
        self.assertAmountEqual(removed[1], tax_delta)
        self.assertGreater(removed[0], ContractingDecimal("0"))
        self.assertGreater(removed[1], ContractingDecimal("0"))

    def test_single_path_supporting_fee_swap_returns_output_amount(self):
        _, pair_id = self.bootstrap_pair()
        self.dex.addLiquidity(
            tokenA="con_tax_token",
            tokenB="currency",
            amountADesired=1000,
            amountBDesired=1000,
            amountAMin=900,
            amountBMin=900,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )

        tax_before = self.tax.balance_of(
            address=self.trader, signer=self.operator
        )
        output = self.dex.swapExactTokensForTokensSupportingFeeOnTransferTokens(
            amountIn=100,
            amountOutMin=1,
            path=[pair_id],
            src="currency",
            to=self.trader,
            deadline=self.deadline,
            signer=self.trader,
            environment={"now": self.now},
        )

        self.assertIsNotNone(output)
        self.assertGreater(output, ContractingDecimal("0"))
        self.assertAmountEqual(
            self.tax.balance_of(address=self.trader, signer=self.operator)
            - tax_before,
            output,
        )

    def test_unsolicited_token_transfer_is_not_credited_to_pair(self):
        _, pair_id = self.bootstrap_pair()
        self.currency.transfer(amount=200, to="con_pairs", signer=self.operator)

        added = self.dex.addLiquidity(
            tokenA="currency",
            tokenB="con_tax_token",
            amountADesired=100,
            amountBDesired=100,
            amountAMin=90,
            amountBMin=90,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )

        self.assertAmountEqual(added[0], "100")
        self.assertAmountEqual(added[1], "95")
        reserves = self.pairs.getReserves(pair=pair_id, signer=self.operator)
        self.assertAmountEqual(reserves[0], "95")
        self.assertAmountEqual(reserves[1], "100")

    def test_supporting_fee_single_pair_rejects_source_outside_pair(self):
        pair_id, _, _ = self.create_pair("con_plain_mid", "currency")
        self.dex.addLiquidity(
            tokenA="con_plain_mid",
            tokenB="currency",
            amountADesired=1000,
            amountBDesired=1000,
            amountAMin=0,
            amountBMin=0,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )
        # Unattributed currency held by con_pairs must not be claimable by
        # paying with a token that is not part of the pair.
        self.currency.transfer(amount=100, to="con_pairs", signer=self.operator)
        mid_before = self.plain_mid.balance_of(address=self.trader)
        out_before = self.plain_out.balance_of(address=self.trader)

        with self.assertRaisesRegex(AssertionError, "SNAKX: INVALID_PATH"):
            self.dex.swapExactTokenForTokenSupportingFeeOnTransferTokens(
                amountIn=50,
                amountOutMin=0,
                pair=pair_id,
                src="con_plain_out",
                to=self.trader,
                deadline=self.deadline,
                signer=self.trader,
                environment={"now": self.now},
            )

        self.assertEqual(self.plain_mid.balance_of(address=self.trader), mid_before)
        self.assertEqual(self.plain_out.balance_of(address=self.trader), out_before)

    def test_sync2_is_router_only(self):
        _, pair_id = self.bootstrap_pair()
        with self.assertRaises(AssertionError):
            self.pairs.sync2(
                pair=pair_id, amount0=1, amount1=0, signer=self.operator
            )

    def test_router_rejects_an_immediate_return_through_the_same_pair(self):
        _, pair, _, _ = self.bootstrap_integer_pair()
        args = dict(amountIn=100, src="currency", path=[pair, pair], signer=self.trader)
        with self.assertRaisesRegex(AssertionError, "SNAKX: INVALID_PATH"):
            self.dex.getAmountsOut(**args)
        # A bad path must fail before the router asks the token for a transfer.
        self.currency.approve(amount=0, to="con_dex", signer=self.trader)
        with self.assertRaisesRegex(AssertionError, "SNAKX: INVALID_PATH"):
            self.dex.swapExactTokensForTokens(
                **args,
                amountOutMin=1,
                to=self.trader,
                deadline=self.deadline,
                environment={"now": self.now},
            )

    def cycle_pairs(self):
        self.client.submit(PLAIN_TOKEN, name="con_third")
        third = self.client.get_contract_proxy("con_third")
        third.transfer(amount=2000, to=self.lp)
        third.approve(amount=2000, to="con_dex", signer=self.lp)
        pairs = []
        for token_a, token_b in (
            ("currency", "con_plain_mid"),
            ("con_plain_mid", "con_plain_out"),
            ("con_plain_out", "currency"),
            ("con_plain_out", "con_third"),
            ("con_third", "con_plain_mid"),
        ):
            pair, _, _ = self.create_pair(token_a, token_b)
            self.dex.addLiquidity(
                tokenA=token_a,
                tokenB=token_b,
                amountADesired=1000,
                amountBDesired=1000,
                amountAMin=1000,
                amountBMin=1000,
                to=self.lp,
                deadline=self.deadline,
                signer=self.lp,
                environment={"now": self.now},
            )
            pairs.append(pair)
        return pairs

    def test_repeated_pair_is_refused_in_either_direction_before_spending(self):
        pairs = self.cycle_pairs()
        ab, bc, ca, cd, db = pairs
        before = [self.pairs.getPoolSnapshot(pair=pair) for pair in pairs]
        for path in ([ab, bc, ca, ab], [ab, bc, cd, db, ab], [ab, bc, ca, str(ab)]):
            args = dict(amountIn=100, src="currency", path=path, signer=self.trader)
            with self.subTest(path=path, action="quote"):
                with self.assertRaisesRegex(AssertionError, "SNAKX: INVALID_PATH"):
                    self.dex.getAmountsOut(**args)
            for swap in (
                self.dex.swapExactTokensForTokens,
                self.dex.swapExactTokensForTokensSupportingFeeOnTransferTokens,
            ):
                with self.subTest(path=path, action=swap):
                    with self.assertRaisesRegex(AssertionError, "SNAKX: INVALID_PATH"):
                        swap(
                            **args,
                            amountOutMin=1,
                            to=self.trader,
                            deadline=self.deadline,
                            environment={"now": self.now},
                        )
                    self.assertEqual(self.currency.balance_of(address=self.trader), 5000)
                    self.assertEqual(self.currency.approved[self.trader, "con_dex"], 5000)
                    self.assertEqual([self.pairs.getPoolSnapshot(pair=p) for p in pairs], before)

    def test_cycle_through_distinct_pairs_pays_the_quote(self):
        path = self.cycle_pairs()[:3]
        args = dict(amountIn=100, src="currency", path=path, signer=self.trader)
        quoted = self.dex.getAmountsOut(**args)[-1]
        self.assertAmountEqual(quoted, ContractingDecimal("76.33833"))
        received = self.dex.swapExactTokensForTokens(
            **args,
            amountOutMin=quoted,
            to=self.trader,
            deadline=self.deadline,
            environment={"now": self.now},
        )
        self.assertEqual(received, quoted)
        self.assertEqual(self.currency.balance_of(address=self.trader), 4900 + quoted)

    def test_multi_hop_path_validation_and_execution(self):
        pair_ab, _, _ = self.create_pair(
            "con_plain_mid",
            "currency",
        )
        pair_bc, _, _ = self.create_pair(
            "con_plain_mid",
            "con_plain_out",
        )
        disconnected, _, _ = self.create_pair(
            "con_plain_out",
            "con_tax_token",
        )

        self.dex.addLiquidity(
            tokenA="currency",
            tokenB="con_plain_mid",
            amountADesired=1000,
            amountBDesired=1000,
            amountAMin=1000,
            amountBMin=1000,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )
        self.dex.addLiquidity(
            tokenA="con_plain_mid",
            tokenB="con_plain_out",
            amountADesired=1000,
            amountBDesired=1000,
            amountAMin=1000,
            amountBMin=1000,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )

        quoted = self.dex.getAmountsOut(
            amountIn=100,
            src="currency",
            path=[pair_ab, pair_bc],
            signer=self.trader,
        )
        self.assertEqual(len(quoted), 3)
        self.assertGreater(quoted[-1], ContractingDecimal("0"))

        out_before = self.plain_out.balance_of(
            address=self.trader, signer=self.operator
        )
        output = self.dex.swapExactTokensForTokens(
            amountIn=100,
            amountOutMin=1,
            path=[pair_ab, pair_bc],
            src="currency",
            to=self.trader,
            deadline=self.deadline,
            signer=self.trader,
            environment={"now": self.now},
        )
        self.assertAmountEqual(
            self.plain_out.balance_of(address=self.trader, signer=self.operator)
            - out_before,
            output,
        )

        with self.assertRaises(AssertionError):
            self.dex.getAmountsOut(
                amountIn=100,
                src="currency",
                path=[pair_ab, disconnected],
                signer=self.trader,
            )

    def test_protocol_fee_mints_liquidity_to_owner(self):
        pair, lp_token, _ = self.create_pair(
            "con_plain_mid",
            "currency",
        )
        self.dex.addLiquidity(
            tokenA="currency",
            tokenB="con_plain_mid",
            amountADesired=1000,
            amountBDesired=1000,
            amountAMin=1000,
            amountBMin=1000,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )

        owner_lp_before = lp_token.balance_of(
            address="sys",
            signer=self.operator,
        )

        self.dex.swapExactTokenForToken(
            amountIn=100,
            amountOutMin=1,
            pair=pair,
            src="currency",
            to=self.trader,
            deadline=self.deadline,
            signer=self.trader,
            environment={"now": self.now},
        )

        k_after_swap = self.reserve_product(pair)
        self.dex.addLiquidity(
            tokenA="currency",
            tokenB="con_plain_mid",
            amountADesired=100,
            amountBDesired=100,
            amountAMin=1,
            amountBMin=1,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )

        owner_lp_after = lp_token.balance_of(
            address="sys",
            signer=self.operator,
        )
        # A sixth of the growth of rootK goes to the owner.
        root, root_last = float(k_after_swap) ** 0.5, 1000
        self.assertAmountEqual(
            owner_lp_after - owner_lp_before,
            1000 * (root - root_last) / (5 * root + root_last),
        )

    def test_protocol_fee_can_be_disabled_without_owner_liquidity_mint(self):
        pair, lp_token, _ = self.create_pair(
            "con_plain_mid",
            "currency",
        )
        self.dex.addLiquidity(
            tokenA="currency",
            tokenB="con_plain_mid",
            amountADesired=1000,
            amountBDesired=1000,
            amountAMin=1000,
            amountBMin=1000,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )

        self.pairs.enableFee(en=False, signer=self.operator)
        owner_lp_before = lp_token.balance_of(
            address="sys",
            signer=self.operator,
        )

        self.dex.swapExactTokenForToken(
            amountIn=100,
            amountOutMin=1,
            pair=pair,
            src="currency",
            to=self.trader,
            deadline=self.deadline,
            signer=self.trader,
            environment={"now": self.now},
        )
        self.dex.addLiquidity(
            tokenA="currency",
            tokenB="con_plain_mid",
            amountADesired=100,
            amountBDesired=100,
            amountAMin=1,
            amountBMin=1,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )

        owner_lp_after = lp_token.balance_of(
            address="sys",
            signer=self.operator,
        )
        self.assertEqual(owner_lp_after, owner_lp_before)
        self.assertEqual(
            self.client.get_var("con_pairs", "pairs", [pair, "kLast"]),
            0,
        )

    def test_protocol_fee_reenable_discards_fee_off_growth(self):
        pair, lp_token, _ = self.create_pair(
            "con_plain_mid",
            "currency",
        )
        self.dex.addLiquidity(
            tokenA="currency",
            tokenB="con_plain_mid",
            amountADesired=1000,
            amountBDesired=1000,
            amountAMin=1000,
            amountBMin=1000,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )

        self.pairs.enableFee(en=False, signer=self.operator)
        self.dex.swapExactTokenForToken(
            amountIn=100,
            amountOutMin=1,
            pair=pair,
            src="currency",
            to=self.trader,
            deadline=self.deadline,
            signer=self.trader,
            environment={"now": self.now},
        )
        self.pairs.enableFee(en=True, signer=self.operator)

        owner_lp_before = lp_token.balance_of(
            address="sys",
            signer=self.operator,
        )
        self.dex.addLiquidity(
            tokenA="currency",
            tokenB="con_plain_mid",
            amountADesired=100,
            amountBDesired=100,
            amountAMin=1,
            amountBMin=1,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )
        owner_lp_after_reenable = lp_token.balance_of(
            address="sys",
            signer=self.operator,
        )
        self.assertEqual(owner_lp_after_reenable, owner_lp_before)

        self.dex.swapExactTokenForToken(
            amountIn=100,
            amountOutMin=1,
            pair=pair,
            src="currency",
            to=self.trader,
            deadline=self.deadline,
            signer=self.trader,
            environment={"now": self.now},
        )
        self.dex.addLiquidity(
            tokenA="currency",
            tokenB="con_plain_mid",
            amountADesired=100,
            amountBDesired=100,
            amountAMin=1,
            amountBMin=1,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )
        owner_lp_after_fee_on_growth = lp_token.balance_of(
            address="sys",
            signer=self.operator,
        )
        self.assertGreater(owner_lp_after_fee_on_growth, owner_lp_after_reenable)

    def test_idempotent_fee_enable_preserves_accrued_protocol_fees(self):
        pair, lp_token, _ = self.create_pair(
            "con_plain_mid",
            "currency",
        )
        self.dex.addLiquidity(
            tokenA="currency",
            tokenB="con_plain_mid",
            amountADesired=1000,
            amountBDesired=1000,
            amountAMin=1000,
            amountBMin=1000,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )
        self.dex.swapExactTokenForToken(
            amountIn=100,
            amountOutMin=1,
            pair=pair,
            src="currency",
            to=self.trader,
            deadline=self.deadline,
            signer=self.trader,
            environment={"now": self.now},
        )

        # Reapplying the current setting is not a toggle and must not reset the
        # pair baseline that captures fee-on growth.
        self.pairs.enableFee(en=True, signer=self.operator)
        owner_lp_before = lp_token.balance_of(
            address="sys",
            signer=self.operator,
        )
        self.dex.addLiquidity(
            tokenA="currency",
            tokenB="con_plain_mid",
            amountADesired=100,
            amountBDesired=100,
            amountAMin=1,
            amountBMin=1,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )
        owner_lp_after = lp_token.balance_of(
            address="sys",
            signer=self.operator,
        )

        self.assertGreater(owner_lp_after, owner_lp_before)

    def test_swap_sequence_preserves_constant_product_invariant(self):
        pair, _, _ = self.create_pair(
            "con_plain_mid",
            "currency",
        )
        self.dex.addLiquidity(
            tokenA="currency",
            tokenB="con_plain_mid",
            amountADesired=2000,
            amountBDesired=2000,
            amountAMin=2000,
            amountBMin=2000,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )

        previous_product = self.reserve_product(pair)
        for src, amount in (
            ("currency", 100),
            ("con_plain_mid", 80),
            ("currency", 125),
            ("con_plain_mid", 55),
            ("currency", 210),
        ):
            self.dex.swapExactTokenForToken(
                amountIn=amount,
                amountOutMin=1,
                pair=pair,
                src=src,
                to=self.trader,
                deadline=self.deadline,
                signer=self.trader,
                environment={"now": self.now},
            )
            current_product = self.reserve_product(pair)
            self.assertGreaterEqual(
                current_product + ContractingDecimal("0.00001"),
                previous_product,
            )
            previous_product = current_product

    def test_large_multi_hop_route_enforces_slippage(self):
        self.client.submit(PLAIN_TOKEN, name="con_plain_tail")
        plain_tail = self.client.get_contract_proxy("con_plain_tail")
        for account in (self.lp, self.trader, self.market_maker):
            plain_tail.transfer(amount=5000, to=account, signer=self.operator)
            plain_tail.approve(amount=5000, to="con_dex", signer=account)

        pair_ab, _, _ = self.create_pair("con_plain_mid", "currency")
        pair_bc, _, _ = self.create_pair("con_plain_mid", "con_plain_out")
        pair_cd, _, _ = self.create_pair("con_plain_out", "con_plain_tail")

        for token_a, token_b in (
            ("currency", "con_plain_mid"),
            ("con_plain_mid", "con_plain_out"),
            ("con_plain_out", "con_plain_tail"),
        ):
            self.dex.addLiquidity(
                tokenA=token_a,
                tokenB=token_b,
                amountADesired=2500,
                amountBDesired=2500,
                amountAMin=2500,
                amountBMin=2500,
                to=self.lp,
                deadline=self.deadline,
                signer=self.lp,
                environment={"now": self.now},
            )

        path = [pair_ab, pair_bc, pair_cd]
        quoted = self.dex.getAmountsOut(
            amountIn=500,
            src="currency",
            path=path,
            signer=self.trader,
        )[-1]
        with self.assertRaises(AssertionError):
            self.dex.swapExactTokensForTokens(
                amountIn=500,
                amountOutMin=quoted + ContractingDecimal("0.00001"),
                path=path,
                src="currency",
                to=self.trader,
                deadline=self.deadline,
                signer=self.trader,
                environment={"now": self.now},
            )

        out_before = plain_tail.balance_of(
            address=self.trader,
            signer=self.operator,
        )
        output = self.dex.swapExactTokensForTokens(
            amountIn=500,
            amountOutMin=quoted,
            path=path,
            src="currency",
            to=self.trader,
            deadline=self.deadline,
            signer=self.trader,
            environment={"now": self.now},
        )
        self.assertAmountEqual(
            plain_tail.balance_of(address=self.trader, signer=self.operator)
            - out_before,
            output,
        )

    def test_multi_hop_rejects_fee_on_transfer_bridge_token(
        self,
    ):
        pair_ab, _, _ = self.create_pair(
            "con_tax_token",
            "currency",
        )
        pair_bc, _, _ = self.create_pair(
            "con_plain_out",
            "con_tax_token",
        )

        self.dex.addLiquidity(
            tokenA="currency",
            tokenB="con_tax_token",
            amountADesired=1000,
            amountBDesired=1000,
            amountAMin=900,
            amountBMin=900,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )
        self.dex.addLiquidity(
            tokenA="con_plain_out",
            tokenB="con_tax_token",
            amountADesired=1000,
            amountBDesired=1000,
            amountAMin=900,
            amountBMin=900,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )

        for swap in (
            self.dex.swapExactTokensForTokens,
            self.dex.swapExactTokensForTokensSupportingFeeOnTransferTokens,
        ):
            with self.assertRaisesRegex(
                AssertionError, "UNSUPPORTED_INTERMEDIATE_FEE_TOKEN"
            ):
                swap(
                    amountIn=100,
                    amountOutMin=1,
                    path=[pair_ab, pair_bc],
                    src="currency",
                    to=self.trader,
                    deadline=self.deadline,
                    signer=self.trader,
                    environment={"now": self.now},
                )

    def is_fee_token(self, token):
        return self.client.get_var("con_dex", "fee_on_transfer_tokens", [token])

    def swap(self, function, src, pair_id, amount=100, to=None):
        """Swap on one pool and return the output next to what the receiver got."""
        pool = self.pairs.getPoolSnapshot(pair=pair_id)
        token = self.client.get_contract_proxy(
            pool["token1"] if src == pool["token0"] else pool["token0"]
        )
        to = to or self.trader
        before = token.balance_of(address=to, signer=self.operator)
        many = function.startswith("swapExactTokensFor")
        route = {"path": [pair_id]} if many else {"pair": pair_id}
        output = getattr(self.dex, function)(
            amountIn=amount,
            amountOutMin=0,
            src=src,
            to=to,
            deadline=self.deadline,
            signer=self.trader,
            environment={"now": self.now},
            **route,
        )
        return output, token.balance_of(address=to, signer=self.operator) - before

    def test_first_deposit_recognises_a_fee_token(self):
        for other in ("currency", "con_plain_mid"):
            with self.subTest(other=other):
                self.pool_with_fee_token(other)

                self.assertTrue(self.is_fee_token("con_tax_token"))
                self.assertFalse(self.is_fee_token(other))
                self.dex.set_fee_on_transfer_token(
                    token="con_tax_token", enabled=False, signer=self.operator
                )

    def test_every_route_trades_a_fee_token(self):
        pair_id, _ = self.pool_with_fee_token("currency")
        for function in (
            "swapExactTokenForToken",
            "swapExactTokensForTokens",
            "swapExactTokenForTokenSupportingFeeOnTransferTokens",
            "swapExactTokensForTokensSupportingFeeOnTransferTokens",
        ):
            for src in ("currency", "con_tax_token"):
                with self.subTest(function=function, src=src):
                    output, received = self.swap(function, src, pair_id)

                    self.assertGreater(output, 0)
                    self.assertAmountEqual(output, received)

    def test_token_that_starts_to_take_a_fee_stays_tradable(self):
        for side in ("in", "out"):
            with self.subTest(side=side):
                name = f"con_late_{side}"
                self.client.submit(LATE_FEE_TOKEN, name=name)
                token = self.client.get_contract_proxy(name)
                for account in (self.lp, self.trader):
                    token.transfer(amount=5000, to=account, signer=self.operator)
                    token.approve(amount=5000, to="con_dex", signer=account)
                pair_id, _, _ = self.create_pair(name, "currency")
                self.deposit((name, "currency"), (1000, 1000), self.lp)
                self.assertFalse(self.is_fee_token(name))
                token.charge(side=side, signer=self.operator)

                output, received = self.swap(
                    "swapExactTokenForToken",
                    name if side == "in" else "currency",
                    pair_id,
                )

                self.assertGreater(output, 0)
                self.assertAmountEqual(output, received)
                self.assertTrue(self.is_fee_token(name))
                self.assertFalse(self.is_fee_token("currency"))

    def test_output_sent_to_the_pools_marks_no_ordinary_token(self):
        pair_id, _ = self.pool_with_fee_token("currency")

        output, _ = self.swap(
            "swapExactTokenForToken", "con_tax_token", pair_id, to="con_pairs"
        )

        self.assertAmountEqual(output, 0)
        self.assertFalse(self.is_fee_token("currency"))

    def test_other_token_of_a_pool_cannot_mark_xian_as_a_fee_token(self):
        self.client.submit(DRAINING_TOKEN, name="con_draining")
        token = self.client.get_contract_proxy("con_draining")
        for account in (self.lp, self.trader):
            token.transfer(amount=5000, to=account, signer=self.operator)
            token.approve(amount=5000, to="con_dex", signer=account)
        pair_id, _, _ = self.create_pair("con_draining", "currency")
        self.deposit(("con_draining", "currency"), (1000, 1000), self.lp)
        receiver = "d" * 64
        self.currency.approve(amount=5000, to="con_draining", signer=receiver)
        token.drain(account=receiver, signer=self.operator)

        output, left = self.swap(
            "swapExactTokenForToken", "con_draining", pair_id, to=receiver
        )

        self.assertFalse(self.is_fee_token("currency"))
        self.assertGreater(output, 0)
        self.assertAmountEqual(left, 0)

    def test_supporting_fee_multi_hop_allows_fee_token_as_final_output(self):
        pair_ab, _, _ = self.create_pair(
            "con_plain_mid",
            "currency",
        )
        pair_bc, _, _ = self.create_pair(
            "con_plain_mid",
            "con_tax_token",
        )

        self.dex.addLiquidity(
            tokenA="currency",
            tokenB="con_plain_mid",
            amountADesired=1000,
            amountBDesired=1000,
            amountAMin=1000,
            amountBMin=1000,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )
        self.dex.addLiquidity(
            tokenA="con_plain_mid",
            tokenB="con_tax_token",
            amountADesired=1000,
            amountBDesired=1000,
            amountAMin=900,
            amountBMin=900,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )

        tax_before = self.tax.balance_of(
            address=self.trader, signer=self.operator
        )
        output = self.dex.swapExactTokensForTokensSupportingFeeOnTransferTokens(
            amountIn=100,
            amountOutMin=1,
            path=[pair_ab, pair_bc],
            src="currency",
            to=self.trader,
            deadline=self.deadline,
            signer=self.trader,
            environment={"now": self.now},
        )

        self.assertGreater(output, ContractingDecimal("0"))
        self.assertAmountEqual(
            self.tax.balance_of(address=self.trader, signer=self.operator)
            - tax_before,
            output,
        )

    def test_set_fee_on_transfer_token_is_owner_only_and_toggleable(self):
        with self.assertRaises(AssertionError):
            self.dex.set_fee_on_transfer_token(
                token="con_tax_token",
                enabled=True,
                signer=self.trader,
            )

        self.dex.set_fee_on_transfer_token(
            token="con_tax_token",
            enabled=True,
            signer=self.operator,
        )
        self.assertTrue(
            self.client.get_var(
                "con_dex", "fee_on_transfer_tokens", ["con_tax_token"]
            )
        )

        self.dex.set_fee_on_transfer_token(
            token="con_tax_token",
            enabled=False,
            signer=self.operator,
        )
        self.assertFalse(
            self.client.get_var(
                "con_dex", "fee_on_transfer_tokens", ["con_tax_token"]
            )
        )

    def test_set_zero_fee_trader_is_owner_only_and_toggleable(self):
        self.assertEqual(
            self.dex.getTradeFeeBps(
                account=self.market_maker, signer=self.operator
            ),
            30,
        )

        with self.assertRaises(AssertionError):
            self.dex.set_zero_fee_trader(
                account=self.market_maker,
                enabled=True,
                signer=self.trader,
            )

        self.dex.set_zero_fee_trader(
            account=self.market_maker,
            enabled=True,
            signer=self.operator,
        )
        self.assertEqual(
            self.dex.getTradeFeeBps(
                account=self.market_maker, signer=self.operator
            ),
            0,
        )
        self.assertEqual(self.dex.getTradeFeeBps(signer=self.market_maker), 0)

        self.dex.set_zero_fee_trader(
            account=self.market_maker,
            enabled=False,
            signer=self.operator,
        )
        self.assertEqual(
            self.dex.getTradeFeeBps(
                account=self.market_maker, signer=self.operator
            ),
            30,
        )

    def test_zero_fee_trader_gets_better_quote_and_execution(self):
        standard_pair, _, _ = self.create_pair(
            "con_plain_mid",
            "currency",
        )
        zero_fee_pair, _, _ = self.create_pair(
            "con_plain_out",
            "currency",
        )

        self.dex.addLiquidity(
            tokenA="currency",
            tokenB="con_plain_mid",
            amountADesired=1000,
            amountBDesired=1000,
            amountAMin=1000,
            amountBMin=1000,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )
        self.dex.addLiquidity(
            tokenA="currency",
            tokenB="con_plain_out",
            amountADesired=1000,
            amountBDesired=1000,
            amountAMin=1000,
            amountBMin=1000,
            to=self.lp,
            deadline=self.deadline,
            signer=self.lp,
            environment={"now": self.now},
        )

        standard_quote = self.dex.getAmountsOut(
            amountIn=100,
            src="currency",
            path=[standard_pair],
            signer=self.trader,
        )[-1]

        self.dex.set_zero_fee_trader(
            account=self.market_maker,
            enabled=True,
            signer=self.operator,
        )
        zero_fee_quote = self.dex.getAmountsOut(
            amountIn=100,
            src="currency",
            path=[zero_fee_pair],
            signer=self.market_maker,
        )[-1]
        self.assertGreater(zero_fee_quote, standard_quote)

        standard_before = self.plain_mid.balance_of(
            address=self.trader, signer=self.operator
        )
        zero_fee_before = self.plain_out.balance_of(
            address=self.market_maker, signer=self.operator
        )

        standard_output = self.dex.swapExactTokenForToken(
            amountIn=100,
            amountOutMin=1,
            pair=standard_pair,
            src="currency",
            to=self.trader,
            deadline=self.deadline,
            signer=self.trader,
            environment={"now": self.now},
        )
        zero_fee_output = self.dex.swapExactTokenForToken(
            amountIn=100,
            amountOutMin=1,
            pair=zero_fee_pair,
            src="currency",
            to=self.market_maker,
            deadline=self.deadline,
            signer=self.market_maker,
            environment={"now": self.now},
        )

        self.assertGreater(zero_fee_output, standard_output)
        self.assertAmountEqual(
            self.plain_mid.balance_of(address=self.trader, signer=self.operator)
            - standard_before,
            standard_output,
        )
        self.assertAmountEqual(
            self.plain_out.balance_of(
                address=self.market_maker, signer=self.operator
            )
            - zero_fee_before,
            zero_fee_output,
        )

if __name__ == "__main__":
    unittest.main()
