MINIMUM_LIQUIDITY = 0.00000001
MAXIMUM_BALANCE = 1e14
DEX_ROUTER = "con_dex"

PairCreated = LogEvent(
    "PairCreated",
    {
	"token0": {'type':str, 'idx':True},
	"token1": {'type':str, 'idx':True},
	"pair":   {'type':int}
	}
)

LpTokenRegistered = LogEvent(
    "LpTokenRegistered",
    {
	"token0":  {'type':str, 'idx':True},
	"token1":  {'type':str, 'idx':True},
	"lpToken": {'type':str}
	}
)
	
Mint = LogEvent(
    "Mint",
    {
	"pair":    {'type':int, 'idx':True},
	"amount0": {'type':(int,decimal)},
	"amount1": {'type':(int,decimal)},
	"to":      {'type':str, 'idx':True}
	}
)
	
Burn = LogEvent(
    "Burn",
    {
	"pair":    {'type':int, 'idx':True},
	"amount0": {'type':(int,decimal)},
	"amount1": {'type':(int,decimal)},
	"to":      {'type':str, 'idx':True}
	}
)

Swap = LogEvent(
    "Swap",
    {
	"pair":       {'type':int, 'idx':True},
	"amount0In":  {'type':(int,decimal)},
	"amount1In":  {'type':(int,decimal)},
	"amount0Out": {'type':(int,decimal)},
	"amount1Out": {'type':(int,decimal)},
	"to":         {'type':(str,int), 'idx':True}
	}
)

Sync = LogEvent(
    "Sync",
    {
	"pair":      {'type':int, 'idx':True},
	"reserve0":  {'type':(int,decimal)},
	"reserve1":  {'type':(int,decimal)},
	}
)

toks_to_pair = Hash(default_value=None)
pairs = Hash(default_value=0)
registered_lp_tokens = Hash(default_value=None)
registered_lp_token_pairs = Hash(default_value=None)
pair_tokens = Hash(default_value=False)
pairs_num = Variable()
feeTo = Variable()
fee_epoch = Variable()
owner = Variable()
pending_owner = Variable()
balances = Hash(default_value=0.0)

LOCK = Variable()


def locked_assert(condition: bool, message: str):
	if not condition:
		LOCK.set(False)
		assert condition, message


REQUIRED_TOKEN_EXPORTS = ("transfer_from", "transfer", "balance_of")
REQUIRED_LP_TOKEN_EXPORTS = ("mint", "burn", "get_metadata")
LP_TOKEN_INTERFACE = [
	importlib.Var("balances", Hash),
	importlib.Var("approvals", Hash),
	importlib.Var("metadata", Hash),
	importlib.Func("change_metadata", args=("key", "value")),
	importlib.Func("transfer", args=("amount", "to")),
	importlib.Func("approve", args=("amount", "to")),
	importlib.Func("transfer_from", args=("amount", "to", "main_account")),
	importlib.Func("balance_of", args=("address",)),
]


def assert_token_contract(token: str):
	for export_name in REQUIRED_TOKEN_EXPORTS:
		assert importlib.has_export(token, export_name), "SNAKX: INVALID_TOKEN"


def assert_lp_token_contract(token: str):
	lp_token = importlib.import_module(token)
	assert importlib.enforce_interface(lp_token, LP_TOKEN_INTERFACE), (
		"SNAKX: INVALID_LP_TOKEN"
	)
	for export_name in REQUIRED_LP_TOKEN_EXPORTS:
		assert importlib.has_export(token, export_name), "SNAKX: INVALID_LP_TOKEN"


def load_token(token: str):
	assert_token_contract(token)
	return importlib.import_module(token)


def load_lp_token_for(pair: int):
	lp_token = pairs[pair, "lpToken"]
	assert lp_token is not None and lp_token != 0, "SNAKX: NO_LP_TOKEN"
	assert_lp_token_contract(lp_token)
	return importlib.import_module(lp_token)


def pair_exists(pair: int):
	token0 = pairs[pair, "token0"]
	return token0 is not None and token0 != 0


def assert_pair_tokens(tokenA: str, tokenB: str):
	assert tokenA != tokenB, 'SNAKX: IDENTICAL_ADDRESSES'
	assert tokenA < tokenB, 'SNAKX: BAD_ORDER'
	# Pair reserves and LP inventory share con_pairs' balance; burn() treats
	# every held LP token as burnable, so an LP token must never be a reserve.
	assert registered_lp_token_pairs[tokenA] == None, 'SNAKX: LP_TOKEN_AS_PAIR_TOKEN'
	assert registered_lp_token_pairs[tokenB] == None, 'SNAKX: LP_TOKEN_AS_PAIR_TOKEN'
	assert_token_contract(tokenA)
	assert_token_contract(tokenB)


def registered_lp_token_for_ordered_pair(tokenA: str, tokenB: str):
	lp_token = registered_lp_tokens[tokenA, tokenB]
	assert lp_token is not None and lp_token != 0, "SNAKX: LP_TOKEN_NOT_REGISTERED"
	return lp_token


def lp_balance_of(pair: int, address: str):
	balance = load_lp_token_for(pair).balance_of(address)
	return 0 if balance is None else balance


def token_precision(token: str):
	if not importlib.has_export(token, "get_metadata"):
		return None
	metadata = importlib.import_module(token).get_metadata()
	if metadata is None:
		return None
	precision = metadata["precision"] if "precision" in metadata else None
	if isinstance(precision, int) and precision >= 0:
		return precision
	return None


def normalize_token_amount(token: str, amount: decimal, round_up: bool = False):
	assert amount >= 0, "SNAKX: NEGATIVE_AMOUNT"
	precision = token_precision(token)
	if precision is None:
		return amount
	mode = "ceil" if round_up else "floor"
	result = quantize(amount, min(precision, 30), mode)
	if precision == 0:
		return int(result)
	return result

def require_account(account: str):
	assert isinstance(account, str) and account != "", "SNAKX: INVALID_ACCOUNT"
	key = account.strip()
	if len(key) != 64 or account == key.lower():
		return
	for character in key:
		if character not in "0123456789abcdefABCDEF":
			return
	assert False, "SNAKX: INVALID_ACCOUNT"


@construct
def constructor(owner_account: str = None):
	# A genesis block deploys this as "sys", an account nobody can sign for.
	if owner_account is None:
		owner_account = ctx.signer
	require_account(owner_account)
	pairs_num.set(0)
	owner.set(owner_account)
	feeTo.set(owner_account)
	fee_epoch.set(0)
	LOCK.set(False)


@export
def change_owner(new_owner: str):
	assert ctx.caller == owner.get(), "SNAKX: FORBIDDEN"
	require_account(new_owner)
	assert new_owner != owner.get(), "SNAKX: ALREADY_OWNER"
	pending_owner.set(new_owner)
	return new_owner


@export
def get_pending_owner():
	return pending_owner.get()


@export
def cancel_ownership_transfer():
	assert ctx.caller == owner.get(), "SNAKX: FORBIDDEN"
	pending_owner.set(None)


# The successor has to accept, so a mistyped account cannot end up as the owner.
@export
def accept_ownership():
	new_owner = pending_owner.get()
	assert new_owner is not None, "SNAKX: NO_PENDING_OWNER"
	assert ctx.caller == new_owner, "SNAKX: FORBIDDEN"
	owner.set(new_owner)
	pending_owner.set(None)
	if feeTo.get() != False:
		feeTo.set(new_owner)
	return new_owner


@export
def enableFee(en: bool):
	assert ctx.caller == owner.get(), "SNAKX: FORBIDDEN"
	assert isinstance(en, bool), "SNAKX: INVALID_FEE_STATE"
	currently_enabled = feeTo.get() != False
	if en == currently_enabled:
		return
	if en:
		feeTo.set(owner.get())
	else:
		feeTo.set(False)
	# Invalidate every pair's fee baseline lazily. This prevents liquidity growth
	# while fees are disabled from being charged after fees are re-enabled, without
	# an unbounded loop over all pairs.
	fee_epoch.set(fee_epoch.get() + 1)


@export
def registerLpToken(tokenA: str, tokenB: str, lpToken: str):
	assert ctx.caller == owner.get(), "SNAKX: FORBIDDEN"
	if(tokenB < tokenA):
		tokenA, tokenB = tokenB, tokenA
	assert_pair_tokens(tokenA, tokenB)
	assert toks_to_pair[tokenA,tokenB] == None, 'SNAKX: PAIR_EXISTS'
	assert registered_lp_tokens[tokenA, tokenB] == None, "SNAKX: LP_TOKEN_ALREADY_REGISTERED"
	assert registered_lp_token_pairs[lpToken] == None, "SNAKX: LP_TOKEN_ALREADY_REGISTERED"
	assert lpToken != tokenA and lpToken != tokenB, "SNAKX: INVALID_LP_TOKEN"
	assert not pair_tokens[lpToken], "SNAKX: PAIR_TOKEN_AS_LP_TOKEN"
	assert_lp_token_contract(lpToken)
	registered_lp_tokens[tokenA, tokenB] = lpToken
	registered_lp_token_pairs[lpToken] = True
	LpTokenRegistered({"token0": tokenA, "token1": tokenB, "lpToken": lpToken})
	return lpToken


@export
def registeredLpTokenFor(tokenA: str, tokenB: str):
	if(tokenB < tokenA):
		tokenA, tokenB = tokenB, tokenA
	return registered_lp_tokens[tokenA, tokenB]
	
#factory
@export
def createPair(tokenA: str, tokenB: str, lpToken: str = None):
	assert_pair_tokens(tokenA, tokenB)
	assert toks_to_pair[tokenA,tokenB] == None, 'SNAKX: PAIR_EXISTS'

	registered_lp_token = registered_lp_token_for_ordered_pair(tokenA, tokenB)
	if lpToken is not None:
		assert lpToken == registered_lp_token, "SNAKX: LP_TOKEN_MISMATCH"
	lpToken = registered_lp_token
	assert_lp_token_contract(lpToken)
	
	
	p_num = pairs_num.get() + 1
	pairs_num.set(p_num)
	pairs[p_num, "token0"] = tokenA
	pairs[p_num, "token1"] = tokenB
	
	pairs[p_num, "reserve0"] = 0.0
	pairs[p_num, "reserve1"] = 0.0
	
	pairs[p_num, "balance0"] = 0.0
	pairs[p_num, "balance1"] = 0.0
	
	pairs[p_num, "blockTimestampLast"] = now
	
	pairs[p_num, "totalSupply"] = 0.0
	pairs[p_num, "lpToken"] = lpToken
	pairs[p_num, "kLast"] = 0.0
	pairs[p_num, "feeEpoch"] = fee_epoch.get()
	pairs[p_num, "creationTime"] = now
	
	toks_to_pair[tokenA,tokenB] = p_num
	pair_tokens[tokenA] = True
	pair_tokens[tokenB] = True
	
	PairCreated({"token0": tokenA, "token1": tokenB, "pair": p_num})
	return p_num
	
@export
def pairFor(tokenA: str, tokenB: str):
	if(tokenB < tokenA):
		tokenA, tokenB = tokenB, tokenA
	return toks_to_pair[tokenA, tokenB]

@export
def lpTokenFor(pair: int):
	assert pair_exists(pair), "SNAKX: INVALID_PAIR"
	lp_token = pairs[pair, "lpToken"]
	assert lp_token is not None and lp_token != 0, "SNAKX: NO_LP_TOKEN"
	return lp_token


def safeTransferFromPair(pair: int, token: str, to: str, value: decimal):
	value = normalize_token_amount(token, value)
	locked_assert(value >= 0 and value <= MAXIMUM_BALANCE, 'p2a Invalid value!')
	t = load_token(token)
	#tok_balances = ForeignHash(foreign_contract=token, foreign_name='balances')
	prev_balance = t.balance_of(ctx.this)

	if(prev_balance == None):
		prev_balance = 0


	if(token == pairs[pair, "token0"]):
		locked_assert(pairs[pair, "balance0"] >= value, 'p2a Not enough coins to send!')
		t.transfer(value, to)
		#new_balance = tok_balances[ctx.this]
		new_balance = t.balance_of(ctx.this)
		locked_assert(new_balance >= 0, "p2a Negative balance!")
		pairs[pair, "balance0"] = pairs[pair, "balance0"] + new_balance - prev_balance
		locked_assert(pairs[pair, "balance0"] >= 0, "p2a Negative pair balance0!")
		return True


	elif(token == pairs[pair, "token1"]):
		locked_assert(pairs[pair, "balance1"] >= value, 'p2a Not enough coins to send!')
		t.transfer(value, to)
		#new_balance = tok_balances[ctx.this]
		new_balance = t.balance_of(ctx.this)
		locked_assert(new_balance >= 0, "p2a Negative balance!")
		pairs[pair, "balance1"] = pairs[pair, "balance1"] + new_balance - prev_balance
		locked_assert(pairs[pair, "balance1"] >= 0, "p2a Negative pair balance1!")
		return True
		
	
	locked_assert(False, "p2a Wrong token!")
	
	return False


def pay_from_pair(pair: int, token: str, to: str, value: decimal):
	# Measured around this one transfer: only the token's own code runs in between,
	# so the other token of the pair cannot make its receiver look short-changed.
	t = load_token(token)
	balance_before = t.balance_of(to) or 0
	safeTransferFromPair(pair, token, to, value)
	return (t.balance_of(to) or 0) - balance_before


def safeTransferFromPairToPair(pair: int, token: str, to: int, value: decimal):
	locked_assert(value >= 0 and value <= MAXIMUM_BALANCE, 'p2p Invalid value!')

	if(token == pairs[pair, "token0"]):
		locked_assert(pairs[pair, "balance0"] >= value, 'p2p Not enough coins to send!')
		
		#prev_balance = pairs[pair, "balance0"]
		
		pairs[pair, "balance0"] = pairs[pair, "balance0"] - value
		
		if(pairs[to, "token0"] == token):
			pairs[to, "balance0"] = pairs[to, "balance0"] + value
		elif(pairs[to, "token1"] == token):
			pairs[to, "balance1"] = pairs[to, "balance1"] + value
		else:
			locked_assert(False, "p2p No token in TO")
		
		new_balance = pairs[pair, "balance0"]
		
		locked_assert(new_balance >= 0, "p2p Negative balance!")
		
		return True
	elif(token == pairs[pair, "token1"]):
		locked_assert(pairs[pair, "balance1"] >= value, 'p2p Not enough coins to send!')
		
		#prev_balance = pairs[pair, "balance1"]
		
		pairs[pair, "balance1"] = pairs[pair, "balance1"] - value
		
		if(pairs[to, "token0"] == token):
			pairs[to, "balance0"] = pairs[to, "balance0"] + value
		elif(pairs[to, "token1"] == token):
			pairs[to, "balance1"] = pairs[to, "balance1"] + value
		else:
			locked_assert(False, "p2p No token in TO")
		
		new_balance = pairs[pair, "balance1"]
		
		locked_assert(new_balance >= 0, "p2p Negative balance!")
		
		return True
	
	locked_assert(False, "p2p Wrong token!")
	
	return False


def sync(pair: int):
	tokenA = pairs[pair, "token0"]
	tokenB = pairs[pair, "token1"]
	
	tA = load_token(tokenA)
	#hashA = ForeignHash(foreign_contract=tokenA, foreign_name='balances')
	#balA = hashA[ctx.this]
	
	balA = tA.balance_of(ctx.this)
	if balA == None:
		balA = 0.0
	
	tB = load_token(tokenB)
	#hashB = ForeignHash(foreign_contract=tokenB, foreign_name='balances')
	#balB = hashB[ctx.this]
	
	balB = tB.balance_of(ctx.this)
	if balB == None:
		balB = 0.0
	
	balances[tokenA] = balA
	balances[tokenB] = balB

#noreentry
@export
def sync2(pair: int, amount0: decimal = 0.0, amount1: decimal = 0.0):
	assert not LOCK.get(), "SNAKX: LOCKED"
	assert ctx.caller == DEX_ROUTER, "SNAKX: FORBIDDEN"
	assert amount0 >= 0 and amount1 >= 0, "SNAKX: NEGATIVE_AMOUNT"
	LOCK.set(True)
	tokenA = pairs[pair, "token0"]
	tokenB = pairs[pair, "token1"]
	
	tA = load_token(tokenA)
	#hashA = ForeignHash(foreign_contract=tokenA, foreign_name='balances')
	#balA = hashA[ctx.this]
	
	balA = tA.balance_of(ctx.this)
	if balA == None:
		balA = 0.0
	
	tB = load_token(tokenB)
	#hashB = ForeignHash(foreign_contract=tokenB, foreign_name='balances')
	#balB = hashB[ctx.this]
	
	balB = tB.balance_of(ctx.this)
	if balB == None:
		balB = 0.0

	locked_assert(balA >= balances[tokenA] + amount0, "SNAKX: token0_missing")
	locked_assert(balB >= balances[tokenB] + amount1, "SNAKX: token1_missing")

	next_balance0 = pairs[pair, "balance0"] + amount0
	next_balance1 = pairs[pair, "balance1"] + amount1

	locked_assert(next_balance0 <= MAXIMUM_BALANCE, "SNAKX: TokenA OVERFLOW")
	locked_assert(next_balance1 <= MAXIMUM_BALANCE, "SNAKX: TokenB OVERFLOW")
	pairs[pair, "balance0"] = next_balance0
	pairs[pair, "balance1"] = next_balance1
	
	balances[tokenA] = balances[tokenA] + amount0
	balances[tokenB] = balances[tokenB] + amount1
	
	LOCK.set(False)


@export
def getReserves(pair: int):
	return pairs[pair, "reserve0"], pairs[pair, "reserve1"], pairs[pair, "blockTimestampLast"]


@export
def getPoolSnapshot(pair: int):
	token0 = pairs[pair, "token0"]
	if not token0:
		return None
	reserve0 = pairs[pair, "reserve0"]
	reserve1 = pairs[pair, "reserve1"]
	return {
		"token0": token0,
		"token1": pairs[pair, "token1"],
		"reserve0": reserve0,
		"reserve1": reserve1,
		# The supply that a deposit or withdrawal is shared by, after the protocol fee.
		"totalSupply": pairs[pair, "totalSupply"] + pending_fee_liquidity(pair, reserve0, reserve1),
		"blockTimestampLast": pairs[pair, "blockTimestampLast"],
		"creationTime": pairs[pair, "creationTime"],
	}
	
@export
def getSurplus(pair: int):
	return pairs[pair, "balance0"] - pairs[pair, "reserve0"], pairs[pair, "balance1"] - pairs[pair, "reserve1"]
	
#def internal_update(pair: int, balance0: decimal, balance1: decimal, UNS_reserve0: decimal, UNS_reserve1: decimal):
def internal_update(pair: int, balance0: decimal, balance1: decimal):
	locked_assert(balance0 <= MAXIMUM_BALANCE and balance1 <= MAXIMUM_BALANCE, "SNAKX: BALANCE OVERFLOW")
	pairs[pair, "reserve0"] = balance0
	pairs[pair, "reserve1"] = balance1
	pairs[pair, "blockTimestampLast"] = now
	Sync({"pair":pair,"reserve0":balance0,"reserve1":balance1})
#emit

# What the protocol earned since the last deposit or withdrawal, in new liquidity.
# Without the fee, kLast is 0 or belongs to an earlier epoch.
def pending_fee_liquidity(pair: int, reserve0: decimal, reserve1: decimal):
	kLast = pairs[pair, "kLast"]
	if kLast == 0 or pairs[pair, "feeEpoch"] != fee_epoch.get():
		return 0
	rootK = sqrt(reserve0 * reserve1)
	rootKLast = sqrt(kLast)
	if rootK <= rootKLast:
		return 0
	return pairs[pair, "totalSupply"] * (rootK - rootKLast) / (rootK * 5 + rootKLast)

def internal_mintFee(pair: int, reserve0: decimal, reserve1: decimal):
	liquidity = pending_fee_liquidity(pair, reserve0, reserve1)
	if liquidity > 0:
		internal_mint(pair, feeTo.get(), liquidity)
	epoch = fee_epoch.get()
	if pairs[pair, "feeEpoch"] != epoch:
		pairs[pair, "feeEpoch"] = epoch
		pairs[pair, "kLast"] = 0.0
	return feeTo.get() != False

def internal_burn(pair: int, src: str, value: decimal):
	pairs[pair, "totalSupply"] = pairs[pair, "totalSupply"] - value
	locked_assert(pairs[pair, "totalSupply"] >= 0, "Negative supply!")
	locked_assert(src == ctx.this, "SNAKX: INVALID_LP_BURN_SOURCE")
	load_lp_token_for(pair).burn(value)


def validate_fee_bps(fee_bps: int):
	assert fee_bps == 0 or fee_bps == 30, "SNAKX: INVALID_FEE_BPS"


def swap_impl(pair: int, amount0Out: decimal, amount1Out: decimal, to: Any, fee_bps: int, to_pair: bool):
	validate_fee_bps(fee_bps)
	assert not LOCK.get(), "SNAKX: LOCKED"
	assert amount0Out > 0 or amount1Out > 0, 'SNAKX: INSUFFICIENT_OUTPUT_AMOUNT'
	reserve0, reserve1, ignore = getReserves(pair)
	assert amount0Out < reserve0 and amount1Out < reserve1, 'SNAKX: INSUFFICIENT_LIQUIDITY'
	token0 = pairs[pair, "token0"]
	token1 = pairs[pair, "token1"]
	if not to_pair:
		assert to != token0 and to != token1, 'SNAKX: INVALID_TO'
	LOCK.set(True)
	amount0Out = normalize_token_amount(token0, amount0Out)
	amount1Out = normalize_token_amount(token1, amount1Out)
	locked_assert(amount0Out > 0 or amount1Out > 0, 'SNAKX: INSUFFICIENT_OUTPUT_AMOUNT')
	locked_assert(amount0Out < reserve0 and amount1Out < reserve1, 'SNAKX: INSUFFICIENT_LIQUIDITY')
	
	received0 = received1 = 0
	if amount0Out > 0:
		if to_pair:
			safeTransferFromPairToPair(pair, token0, to, amount0Out)
		else:
			received0 = pay_from_pair(pair, token0, to, amount0Out)
	if amount1Out > 0:
		if to_pair:
			safeTransferFromPairToPair(pair, token1, to, amount1Out)
		else:
			received1 = pay_from_pair(pair, token1, to, amount1Out)
	balance0 = pairs[pair, "balance0"]
	balance1 = pairs[pair, "balance1"]
	amount0In = balance0 - (reserve0 - amount0Out) if balance0 > reserve0 - amount0Out else 0
	amount1In = balance1 - (reserve1 - amount1Out) if balance1 > reserve1 - amount1Out else 0
	locked_assert(amount0In > 0 or amount1In > 0, 'SNAKX: INSUFFICIENT_INPUT_AMOUNT')
	fee_rate = fee_bps / 10000
	balance0Adjusted = balance0 - (amount0In * fee_rate)
	balance1Adjusted = balance1 - (amount1In * fee_rate)
	locked_assert((balance0Adjusted * balance1Adjusted) >= (reserve0 * reserve1), 'SNAKX: K')

	internal_update(pair, balance0, balance1)
	if not to_pair:
		sync(pair)
	
	Swap({"pair": pair,
		"amount0In": amount0In, "amount1In": amount1In,
		"amount0Out": amount0Out, "amount1Out": amount1Out,
		"to": to})
		
	LOCK.set(False)
	return received0, received1

#noreentry
@export
def burn(pair: int, to: str):
	assert not LOCK.get(), "SNAKX: LOCKED"
	LOCK.set(True)
	
	reserve0, reserve1, ignore = getReserves(pair)
	
	token0 = pairs[pair, "token0"]
	token1 = pairs[pair, "token1"]
	balance0 = pairs[pair, "balance0"]
	balance1 = pairs[pair, "balance1"]

	liquidity = lp_balance_of(pair, ctx.this)
	
	feeOn = internal_mintFee(pair, reserve0, reserve1)
	totalSupply = pairs[pair, "totalSupply"]
	amount0 = normalize_token_amount(token0, (liquidity * balance0) / totalSupply)
	amount1 = normalize_token_amount(token1, (liquidity * balance1) / totalSupply)
	locked_assert(amount0 > 0 and amount1 > 0, 'SNAKX: INSUFFICIENT_LIQUIDITY_BURNED')
	internal_burn(pair, ctx.this, liquidity)
	safeTransferFromPair(pair, token0, to, amount0)
	safeTransferFromPair(pair, token1, to, amount1)
	
	balance0 = pairs[pair, "balance0"]
	balance1 = pairs[pair, "balance1"]
	

	#internal_update(pair, balance0, balance1, UNS_reserve0, UNS_reserve1);
	internal_update(pair, balance0, balance1)
	sync(pair)
	if (feeOn):
		pairs[pair, "kLast"] = balance0 * balance1
		
	Burn({"pair": pair, "amount0": amount0, "amount1": amount1, "to": to})
	
	LOCK.set(False)
	return amount0, amount1


def internal_mint(pair: int, to: str, value: decimal):
	pairs[pair, "totalSupply"] = pairs[pair, "totalSupply"] + value
	load_lp_token_for(pair).mint(value, to)

#noreentry
@export
def mint(pair: int, to: str):
	assert not LOCK.get(), "SNAKX: LOCKED"
	LOCK.set(True)
	
	reserve0, reserve1, ignore = getReserves(pair)
	balance0 = pairs[pair, "balance0"]
	balance1 = pairs[pair, "balance1"]
	
	amount0 = balance0 - reserve0
	amount1 = balance1 - reserve1
	
	feeOn = internal_mintFee(pair, reserve0, reserve1)
	totalSupply = pairs[pair, "totalSupply"]
	
	liquidity = 0
	if (totalSupply == 0):
		liquidity = sqrt(amount0 * amount1) - MINIMUM_LIQUIDITY
	else:
		liquidity = min((amount0 * totalSupply) / reserve0, (amount1 * totalSupply) / reserve1)
	locked_assert(liquidity > 0, 'SNAKX: INSUFFICIENT_LIQUIDITY_MINTED')
	if (totalSupply == 0):
		internal_mint(pair, "DEAD", MINIMUM_LIQUIDITY) # permanently lock the first MINIMUM_LIQUIDITY tokens
	internal_mint(pair, to, liquidity)
	
	#internal_update(pair, balance0, balance1, UNS_reserve0, UNS_reserve1);
	internal_update(pair, balance0, balance1)
	sync(pair)
	if (feeOn):
		pairs[pair, "kLast"] = balance0 * balance1
	
	Mint({"pair": pair, "amount0": amount0, "amount1": amount1, "to": to})
	
	LOCK.set(False)
	return liquidity
	
			
#noreentry
@export
def swap(pair: int, amount0Out: decimal, amount1Out: decimal, to: str):
	swap_impl(pair, amount0Out, amount1Out, to, 30, False)
	
#noreentry
@export
def swapToPair(pair: int, amount0Out: decimal, amount1Out: decimal, to: int):
	swap_impl(pair, amount0Out, amount1Out, to, 30, True)


@export
def routerSwap(pair: int, amount0Out: decimal, amount1Out: decimal, to: str, fee_bps: int):
	assert ctx.caller == DEX_ROUTER, "SNAKX: FORBIDDEN"
	return swap_impl(pair, amount0Out, amount1Out, to, fee_bps, False)


@export
def routerSwapToPair(pair: int, amount0Out: decimal, amount1Out: decimal, to: int, fee_bps: int):
	assert ctx.caller == DEX_ROUTER, "SNAKX: FORBIDDEN"
	swap_impl(pair, amount0Out, amount1Out, to, fee_bps, True)
