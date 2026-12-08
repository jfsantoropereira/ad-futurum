"""`adf-ctrl/1`: a player's deterministic 50 Hz finite-state vehicle controller.

Everything here is pure Python on floats: a tokenizer, a recursive-descent parser that builds a
small AST, a validator that mirrors `validateControlProgram` in shared/v3/worker-protocol.js
(same grammar, same node and depth counts, same limits), and an evaluator. Nothing is ever
handed to `eval`/`exec`, there is no `**` and no libm transcendental, so a program evaluates to
the same bits on every run of the same arch, which keeps replay of a checkpoint window exact.

Arithmetic rules (so a program can never throw or poison the controls):
  - booleans are 1.0 / 0.0; comparisons, `!`, `&&`, `||` answer 1.0 or 0.0
  - `x / 0` and `x % 0` answer 0.0; `%` truncates like JavaScript (math.fmod)
  - `sqrt` of a negative answers 0.0
  - any non-finite intermediate result becomes 0.0
"""

from __future__ import annotations

import copy
import json
import math
from typing import Any, Iterable

from protocol import (
    CONTROL_PROGRAM_FORMAT,
    CONTROL_PROGRAM_FUNCS,
    CONTROL_PROGRAM_LIMITS,
    CONTROL_PROGRAM_VARS,
)

TICK_MS = 20  # one 50 Hz control tick
LIM = CONTROL_PROGRAM_LIMITS
SET_VARS = frozenset(CONTROL_PROGRAM_VARS)
SET_FUNCS = frozenset(CONTROL_PROGRAM_FUNCS)
FUNC_ARITY = {"abs": 1, "min": 2, "max": 2, "clamp": 3, "sqrt": 1, "sign": 1, "wrap_deg": 1}

OUTPUT_KEYS = (
    "throttle", "steer", "arm_pitch", "scoop_pitch", "dig", "drill", "drill_speed", "brake",
    "target_x", "target_z", "joint_targets", "dampers",
)
UNIT_OUTPUTS = ("throttle", "steer", "arm_pitch", "scoop_pitch", "drill_speed")  # clamped to [-1, 1]
BOOL_OUTPUTS = ("dig", "drill", "brake")                                         # > 0.5 means on
POINT_OUTPUTS = ("target_x", "target_z")                                         # metres, ADF site
MAP_OUTPUTS = ("joint_targets", "dampers")
ROOT_KEYS = frozenset(("format", "initial", "vars", "max_runtime_s", "states"))
STATE_KEYS = frozenset(("outputs", "set_vars", "transitions", "terminal"))
TRANSITION_KEYS = frozenset(("when", "to"))

_TWO_CHAR_OPS = ("<=", ">=", "==", "!=", "&&", "||")
_ONE_CHAR_OPS = "+-*/%<>!?:(),"
_DIGITS = "0123456789"
_ID_START = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_"
_ID_CHARS = _ID_START + _DIGITS
# What JavaScript's regex `\s` matches (the JS validator skips exactly these), not str.isspace().
_JS_SPACE = frozenset("\t\n\v\f\r \u00a0\u1680\u2028\u2029\u202f\u205f\u3000\ufeff"
                      + "".join(chr(c) for c in range(0x2000, 0x200B)))


class ControlProgramError(ValueError):
    """A program that does not validate; `errors` lists every problem found, each with its path."""

    def __init__(self, errors: list[str]) -> None:
        super().__init__("; ".join(errors) if errors else "invalid control program")
        self.errors = list(errors)


class _ParseError(Exception):
    pass


def _is_slug(s: Any) -> bool:
    # Same as SLUG_RE in worker-protocol.js: ^[a-z][a-z0-9_]{0,47}$
    if not isinstance(s, str) or not 1 <= len(s) <= 48:
        return False
    if not ("a" <= s[0] <= "z"):
        return False
    return all(("a" <= c <= "z") or ("0" <= c <= "9") or c == "_" for c in s[1:])


def _is_number(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v))


# ----------------------------------------------------------------------
# Tokenizer and parser
# ----------------------------------------------------------------------

def _tokenize(expr: str) -> list[tuple[str, Any]]:
    tokens: list[tuple[str, Any]] = []
    i, n = 0, len(expr)
    while i < n:
        ch = expr[i]
        if ch in _JS_SPACE:
            i += 1
            continue
        two = expr[i:i + 2]
        if two in _TWO_CHAR_OPS:
            tokens.append(("op", two))
            i += 2
            continue
        if ch in _ONE_CHAR_OPS:
            tokens.append(("op", ch))
            i += 1
            continue
        if ch in _DIGITS or ch == ".":
            # [0-9]+(\.[0-9]+)? or \.[0-9]+ (no exponent, no trailing dot), as the JS validator.
            j = i
            while j < n and expr[j] in _DIGITS:
                j += 1
            if j < n and expr[j] == "." and j + 1 < n and expr[j + 1] in _DIGITS:
                j += 1
                while j < n and expr[j] in _DIGITS:
                    j += 1
            if j == i:
                raise _ParseError(f'invalid number near "{expr[i:i + 12]}"')
            text = expr[i:j]
            value = float(text)
            if not math.isfinite(value):
                raise _ParseError(f'invalid number near "{expr[i:i + 12]}"')
            tokens.append(("num", value))
            i = j
            continue
        if ch in _ID_START:
            j = i + 1
            while j < n and expr[j] in _ID_CHARS:
                j += 1
            tokens.append(("id", expr[i:j]))
            i = j
            continue
        raise _ParseError(f'illegal character "{ch}"')
    return tokens


class _Parser:
    """Recursive descent with the exact node and depth accounting of validateControlExpr (JS)."""

    def __init__(self, tokens: list[tuple[str, Any]], user_vars: Iterable[str]) -> None:
        self.toks = tokens
        self.pos = 0
        self.nodes = 0
        self.user_vars = frozenset(user_vars)

    def _peek(self) -> tuple[str, Any] | None:
        return self.toks[self.pos] if self.pos < len(self.toks) else None

    def _next(self) -> tuple[str, Any] | None:
        tok = self._peek()
        self.pos += 1
        return tok

    def _peek_op(self, *ops: str) -> bool:
        tok = self._peek()
        return tok is not None and tok[0] == "op" and tok[1] in ops

    def _bump(self) -> None:
        self.nodes += 1
        if self.nodes > LIM["max_ast_nodes"]:
            raise _ParseError("ast_limit")

    def parse(self) -> tuple:
        node = self._expr(0)
        if self.pos != len(self.toks):
            raise _ParseError(f'unexpected trailing token "{self.toks[self.pos][1]}"')
        return node

    def _expr(self, d: int) -> tuple:
        return self._ternary(d)

    def _ternary(self, d: int) -> tuple:
        if d > LIM["max_parse_depth"]:
            raise _ParseError("depth_limit")
        cond = self._or(d)
        if self._peek_op("?"):
            self._bump()
            self._next()
            a = self._expr(d + 1)
            tok = self._next()
            if tok is None or tok[1] != ":":
                raise _ParseError('expected ":" in ternary')
            b = self._expr(d + 1)
            return ("?", cond, a, b)
        return cond

    def _binary(self, d: int, ops: tuple[str, ...], sub) -> tuple:
        left = sub(d)
        while self._peek_op(*ops):
            self._bump()
            op = self._next()[1]
            right = sub(d)
            left = ("b", op, left, right)
        return left

    def _or(self, d: int) -> tuple:
        return self._binary(d, ("||",), self._and)

    def _and(self, d: int) -> tuple:
        return self._binary(d, ("&&",), self._eq)

    def _eq(self, d: int) -> tuple:
        return self._binary(d, ("==", "!="), self._rel)

    def _rel(self, d: int) -> tuple:
        return self._binary(d, ("<", "<=", ">", ">="), self._add)

    def _add(self, d: int) -> tuple:
        return self._binary(d, ("+", "-"), self._mul)

    def _mul(self, d: int) -> tuple:
        return self._binary(d, ("*", "/", "%"), self._unary)

    def _unary(self, d: int) -> tuple:
        if d > LIM["max_parse_depth"]:
            raise _ParseError("depth_limit")
        if self._peek_op("+", "-", "!"):
            self._bump()
            op = self._next()[1]
            return ("u", op, self._unary(d + 1))
        return self._primary(d)

    def _primary(self, d: int) -> tuple:
        if d > LIM["max_parse_depth"]:
            raise _ParseError("depth_limit")
        tok = self._next()
        if tok is None:
            raise _ParseError("unexpected end of expression")
        self._bump()
        kind, val = tok
        if kind == "num":
            return ("n", float(val))
        if kind == "op" and val == "(":
            inner = self._expr(d + 1)
            close = self._next()
            if close is None or close[1] != ")":
                raise _ParseError('missing ")"')
            return inner
        if kind == "id":
            if val == "true":
                return ("n", 1.0)
            if val == "false":
                return ("n", 0.0)
            if self._peek_op("("):
                if val not in SET_FUNCS:
                    raise _ParseError(f'disallowed function "{val}"')
                self._next()
                args: list[tuple] = []
                if not self._peek_op(")"):
                    while True:
                        args.append(self._expr(d + 1))
                        if self._peek_op(","):
                            self._next()
                            continue
                        break
                close = self._next()
                if close is None or close[1] != ")":
                    raise _ParseError(f'missing ")" after {val}(...)')
                expected = FUNC_ARITY[val]
                if len(args) != expected:
                    raise _ParseError(f"{val}() expects {expected} arg(s), got {len(args)}")
                return ("f", val, tuple(args))
            if val not in SET_VARS and val not in self.user_vars:
                raise _ParseError(f'unknown identifier "{val}"')
            return ("v", val)
        raise _ParseError(f'unexpected token "{val}"')


def compile_expr(expr: Any, user_vars: Iterable[str] = (), path: str = "expr") -> tuple:
    """Parse one `adf-ctrl/1` expression (string, number or boolean) into an AST, or raise."""
    errors: list[str] = []
    node = _compile_into(expr, frozenset(user_vars), path, errors)
    if errors:
        raise ControlProgramError(errors)
    return node


def _compile_into(expr: Any, user_vars: frozenset[str], path: str, errors: list[str]) -> tuple | None:
    if isinstance(expr, bool):
        return ("n", 1.0 if expr else 0.0)
    if isinstance(expr, (int, float)):
        if not math.isfinite(float(expr)):
            errors.append(f"{path}: non-finite number")
            return None
        return ("n", float(expr))
    if not isinstance(expr, str) or all(c in _JS_SPACE for c in expr):
        errors.append(f"{path}: expression string, number, or boolean required")
        return None
    if len(expr) > LIM["max_expr_len"]:
        errors.append(f"{path}: expression exceeds {LIM['max_expr_len']} chars")
        return None
    if "**" in expr:
        errors.append(f'{path}: exponentiation "**" is forbidden')
        return None
    try:
        return _Parser(_tokenize(expr), user_vars).parse()
    except _ParseError as exc:
        errors.append(f"{path}: {exc}")
        return None


# ----------------------------------------------------------------------
# Evaluator
# ----------------------------------------------------------------------

def _fin(x: float) -> float:
    return x if math.isfinite(x) else 0.0


def _wrap_deg(x: float) -> float:
    r = math.fmod(x + 180.0, 360.0)
    if r < 0.0:
        r += 360.0
    return r - 180.0


def evaluate(node: tuple, env: dict[str, float]) -> float:
    """Value of a compiled expression with `env` (every name the program may read). Never raises."""
    kind = node[0]
    if kind == "n":
        return node[1]
    if kind == "v":
        return _fin(float(env.get(node[1], 0.0)))
    if kind == "u":
        a = evaluate(node[2], env)
        op = node[1]
        if op == "-":
            return -a if a != 0.0 else 0.0
        if op == "!":
            return 1.0 if a == 0.0 else 0.0
        return a
    if kind == "b":
        op = node[1]
        if op == "&&":
            return 1.0 if (evaluate(node[2], env) != 0.0 and evaluate(node[3], env) != 0.0) else 0.0
        if op == "||":
            return 1.0 if (evaluate(node[2], env) != 0.0 or evaluate(node[3], env) != 0.0) else 0.0
        a = evaluate(node[2], env)
        b = evaluate(node[3], env)
        if op == "+":
            return _fin(a + b)
        if op == "-":
            return _fin(a - b)
        if op == "*":
            return _fin(a * b)
        if op == "/":
            return 0.0 if b == 0.0 else _fin(a / b)
        if op == "%":
            return 0.0 if b == 0.0 else _fin(math.fmod(a, b))
        if op == "<":
            return 1.0 if a < b else 0.0
        if op == "<=":
            return 1.0 if a <= b else 0.0
        if op == ">":
            return 1.0 if a > b else 0.0
        if op == ">=":
            return 1.0 if a >= b else 0.0
        if op == "==":
            return 1.0 if a == b else 0.0
        if op == "!=":
            return 1.0 if a != b else 0.0
        return 0.0
    if kind == "?":
        return evaluate(node[2], env) if evaluate(node[1], env) != 0.0 else evaluate(node[3], env)
    if kind == "f":
        name = node[1]
        args = [evaluate(a, env) for a in node[2]]
        if name == "abs":
            return abs(args[0])
        if name == "min":
            return args[0] if args[0] <= args[1] else args[1]
        if name == "max":
            return args[0] if args[0] >= args[1] else args[1]
        if name == "clamp":
            x, lo, hi = args
            return lo if x < lo else (hi if x > hi else x)
        if name == "sqrt":
            return math.sqrt(args[0]) if args[0] > 0.0 else 0.0
        if name == "sign":
            return 1.0 if args[0] > 0.0 else (-1.0 if args[0] < 0.0 else 0.0)
        if name == "wrap_deg":
            return _fin(_wrap_deg(args[0]))
    return 0.0


# ----------------------------------------------------------------------
# Program validation (mirror of validateControlProgram)
# ----------------------------------------------------------------------

def _js_number(x: float | int) -> str:
    """Number.prototype.toString for a finite number (what JSON.stringify writes)."""
    if isinstance(x, int):
        return str(x)
    if x == 0.0:
        return "0"
    sign = "-" if x < 0 else ""
    r = repr(abs(float(x)))
    mant, _, exp = r.partition("e")
    e10 = int(exp) if exp else 0
    whole, _, frac = mant.partition(".")
    digits = (whole + frac).lstrip("0")
    point = len(whole) + e10 - (len(whole + frac) - len((whole + frac).lstrip("0")))
    digits = digits.rstrip("0") or "0"
    k, n = len(digits), point
    if k <= n <= 21:
        out = digits + "0" * (n - k)
    elif 0 < n <= 21:
        out = digits[:n] + "." + digits[n:]
    elif -6 < n <= 0:
        out = "0." + "0" * (-n) + digits
    else:
        e = n - 1
        out = digits[0] + ("." + digits[1:] if k > 1 else "") + "e" + ("+" if e >= 0 else "-") + str(abs(e))
    return sign + out


def _js_string_len(text: str) -> int:
    """UTF-16 length of JSON.stringify(text), quotes included."""
    n = 2
    for c in text:
        o = ord(c)
        if c in '"\\' or c in "\b\f\n\r\t":
            n += 2
        elif o < 0x20 or 0xD800 <= o <= 0xDFFF:
            n += 6
        else:
            n += 2 if o > 0xFFFF else 1
    return n


def _json_len(value: Any) -> int:
    """JSON.stringify(value).length as JavaScript counts it (the frozen max_bytes check)."""
    if value is None:
        return 4
    if isinstance(value, bool):
        return 4 if value else 5
    if isinstance(value, (int, float)):
        if isinstance(value, float) and not math.isfinite(value):
            return 4  # JSON.stringify writes null
        return len(_js_number(value))
    if isinstance(value, str):
        return _js_string_len(value)
    if isinstance(value, (list, tuple)):
        return 2 + sum(_json_len(v) for v in value) + max(0, len(value) - 1)
    if isinstance(value, dict):
        return 2 + sum(_js_string_len(str(k)) + 1 + _json_len(v) for k, v in value.items()) + max(0, len(value) - 1)
    return LIM["max_bytes"] + 1


def compile_program(program: Any) -> dict[str, Any]:
    """Validate an `adf-ctrl/1` program and compile every expression. Raises ControlProgramError."""
    errors: list[str] = []
    if not isinstance(program, dict):
        raise ControlProgramError(["program must be an object"])
    size = _json_len(program)
    if size > LIM["max_bytes"]:
        raise ControlProgramError([f"program JSON ({size} B) exceeds {LIM['max_bytes']} B"])
    for k in program:
        if k not in ROOT_KEYS:
            errors.append(f"program.{k}: unknown field")
    if program.get("format") != CONTROL_PROGRAM_FORMAT:
        errors.append(f'program.format: expected "{CONTROL_PROGRAM_FORMAT}"')
    max_runtime_s = float(LIM["max_runtime_s"])
    if "max_runtime_s" in program:
        mr = program["max_runtime_s"]
        if not _is_number(mr) or float(mr) <= 0.0 or float(mr) > LIM["max_runtime_s"]:
            errors.append(f"program.max_runtime_s: must be in (0, {LIM['max_runtime_s']}] s")
        else:
            max_runtime_s = float(mr)
    user_vars: dict[str, float] = {}
    if "vars" in program:
        pv = program["vars"]
        if not isinstance(pv, dict):
            errors.append("program.vars: object mapping var_name -> finite number required")
        else:
            if len(pv) > LIM["max_vars"]:
                errors.append(f"program.vars: max {LIM['max_vars']} variables")
            for k, v in pv.items():
                if not _is_slug(k) or k in SET_VARS or k in SET_FUNCS:
                    errors.append(f"program.vars.{k}: invalid or reserved variable name")
                elif not _is_number(v):
                    errors.append(f"program.vars.{k}: finite number required")
                else:
                    user_vars[k] = float(v)
    states = program.get("states")
    if not isinstance(states, dict):
        errors.append("program.states: object required")
        raise ControlProgramError(errors)
    names = list(states.keys())
    if not names or len(names) > LIM["max_states"]:
        errors.append(f"program.states: 1..{LIM['max_states']} states required")
    initial = program.get("initial")
    if not isinstance(initial, str) or initial not in states:
        errors.append("program.initial: must name a defined state")
    uv = frozenset(user_vars)
    compiled: dict[str, dict[str, Any]] = {}
    total_transitions = 0
    for sname in names:
        sp = f"program.states.{sname}"
        if not _is_slug(sname):
            errors.append(f"{sp}: invalid state slug")
        st = states[sname]
        if not isinstance(st, dict):
            errors.append(f"{sp}: object required")
            continue
        for k in st:
            if k not in STATE_KEYS:
                errors.append(f"{sp}.{k}: unknown field")
        terminal = st.get("terminal", False)
        if not isinstance(terminal, bool):
            errors.append(f"{sp}.terminal: boolean required")
            terminal = False
        outputs: dict[str, Any] = {}
        if "outputs" in st:
            so = st["outputs"]
            if not isinstance(so, dict):
                errors.append(f"{sp}.outputs: object required")
            else:
                for ok, ov in so.items():
                    if ok not in OUTPUT_KEYS:
                        errors.append(f"{sp}.outputs.{ok}: unsupported output key")
                    elif ok in MAP_OUTPUTS:
                        if not isinstance(ov, dict):
                            errors.append(f"{sp}.outputs.{ok}: object required")
                        else:
                            sub: dict[str, tuple] = {}
                            for mid, expr in ov.items():
                                if not _is_slug(mid):
                                    errors.append(f"{sp}.outputs.{ok}.{mid}: invalid id")
                                else:
                                    node = _compile_into(expr, uv, f"{sp}.outputs.{ok}.{mid}", errors)
                                    if node is not None:
                                        sub[mid] = node
                            outputs[ok] = sub
                    else:
                        node = _compile_into(ov, uv, f"{sp}.outputs.{ok}", errors)
                        if node is not None:
                            outputs[ok] = node
        set_vars: dict[str, tuple] = {}
        if "set_vars" in st:
            ss = st["set_vars"]
            if not isinstance(ss, dict):
                errors.append(f"{sp}.set_vars: object required")
            else:
                for vk, expr in ss.items():
                    if vk not in uv:
                        errors.append(f"{sp}.set_vars.{vk}: must be declared in program.vars")
                    else:
                        node = _compile_into(expr, uv, f"{sp}.set_vars.{vk}", errors)
                        if node is not None:
                            set_vars[vk] = node
        transitions: list[tuple[tuple, str]] = []
        if "transitions" in st:
            trs = st["transitions"]
            if not isinstance(trs, list):
                errors.append(f"{sp}.transitions: array required")
            else:
                if len(trs) > LIM["max_transitions_per_state"]:
                    errors.append(f"{sp}.transitions: max {LIM['max_transitions_per_state']}")
                for ti, tr in enumerate(trs):
                    total_transitions += 1
                    tp = f"{sp}.transitions[{ti}]"
                    if not isinstance(tr, dict):
                        errors.append(f"{tp}: object required")
                        continue
                    for k in tr:
                        if k not in TRANSITION_KEYS:
                            errors.append(f"{tp}.{k}: unknown field")
                    to = tr.get("to")
                    if not isinstance(to, str) or to not in states:
                        errors.append(f'{tp}.to: unknown target state "{to}"')
                    node = _compile_into(tr.get("when"), uv, f"{tp}.when", errors)
                    if node is not None and isinstance(to, str):
                        transitions.append((node, to))
        compiled[sname] = {"terminal": terminal, "outputs": outputs, "set_vars": set_vars, "transitions": transitions}
    if total_transitions > LIM["max_transitions_total"]:
        errors.append(f"program: {total_transitions} transitions exceed max {LIM['max_transitions_total']}")
    if errors:
        raise ControlProgramError(errors)
    return {
        "initial": initial,
        "max_runtime_s": max_runtime_s,
        "vars": user_vars,
        "states": compiled,
    }


def validate_control_program(program: Any) -> tuple[bool, list[str]]:
    """(ok, errors), like validateControlProgram in JS."""
    try:
        compile_program(program)
    except ControlProgramError as exc:
        return False, exc.errors
    return True, []


# ----------------------------------------------------------------------
# Runtime
# ----------------------------------------------------------------------

class ControlProgram:
    """One installed program and where it stands. `step` runs exactly one 50 Hz tick."""

    def __init__(self, source: dict[str, Any]) -> None:
        compiled = compile_program(source)
        # A private canonical copy: the caller's dict may change after install.
        self.source: dict[str, Any] = json.loads(json.dumps(source, separators=(",", ":")))
        self._states = compiled["states"]
        self.max_runtime_s: float = compiled["max_runtime_s"]
        self.initial: str = compiled["initial"]
        self.state: str = self.initial
        self.tick: int = 0
        self.state_tick: int = 0
        self.vars: dict[str, float] = dict(compiled["vars"])
        self.active: bool = True
        self.terminal: bool = False
        self.stopped_reason: str | None = None
        # A target set by the program's own `target_x` / `target_z` outputs (ADF site metres).
        self.target: list[float] | None = None

    # -- serialization ---------------------------------------------------

    def to_snapshot(self) -> dict[str, Any]:
        return {
            "format": CONTROL_PROGRAM_FORMAT,
            "source": copy.deepcopy(self.source),
            "state": self.state,
            "tick": int(self.tick),
            "state_tick": int(self.state_tick),
            "vars": {k: float(v) for k, v in self.vars.items()},
            "active": bool(self.active),
            "terminal": bool(self.terminal),
            "stopped_reason": self.stopped_reason,
            "target": list(self.target) if self.target is not None else None,
        }

    @classmethod
    def from_snapshot(cls, snap: dict[str, Any]) -> "ControlProgram":
        if not isinstance(snap, dict) or snap.get("format", CONTROL_PROGRAM_FORMAT) != CONTROL_PROGRAM_FORMAT:
            raise ControlProgramError(["program snapshot: unknown format"])
        prog = cls(snap.get("source"))
        state = snap.get("state", prog.initial)
        if state in prog._states:
            prog.state = state
        prog.tick = max(0, int(snap.get("tick", 0)))
        prog.state_tick = max(0, int(snap.get("state_tick", 0)))
        for k, v in (snap.get("vars") or {}).items():
            if k in prog.vars and _is_number(v):
                prog.vars[k] = float(v)
        prog.active = bool(snap.get("active", True))
        prog.terminal = bool(snap.get("terminal", False))
        reason = snap.get("stopped_reason")
        prog.stopped_reason = reason if isinstance(reason, str) else None
        tg = snap.get("target")
        if isinstance(tg, (list, tuple)) and len(tg) == 2 and all(_is_number(v) for v in tg):
            prog.target = [float(tg[0]), float(tg[1])]
        return prog

    def runtime_state(self) -> dict[str, Any]:
        """Everything but the source: what telemetry and checkpoint receipts report."""
        snap = self.to_snapshot()
        snap.pop("source")
        return snap

    # -- execution -------------------------------------------------------

    def stop(self, reason: str) -> None:
        self.active = False
        self.stopped_reason = reason

    @property
    def t_s(self) -> float:
        return self.tick * TICK_MS / 1000.0

    @property
    def state_t_s(self) -> float:
        return self.state_tick * TICK_MS / 1000.0

    def step(self, telemetry: dict[str, float]) -> dict[str, Any] | None:
        """One tick from tick-start telemetry. Returns the outputs, or None once the program stops.

        Order: runtime limit, then the current state's transitions (the first whose `when` holds
        fires; at most one per tick), then a terminal state stops the program, else the state's
        outputs and `set_vars` are evaluated against the same values (assignments land together).
        """
        if not self.active:
            return None
        if self.t_s >= self.max_runtime_s:
            self.stop("max_runtime")
            return None
        env = self._env(telemetry)
        st = self._states[self.state]
        if not st["terminal"]:
            for node, to in st["transitions"]:
                if evaluate(node, env) != 0.0:
                    self.state = to
                    self.state_tick = 0
                    env["state_t_s"] = 0.0
                    st = self._states[to]
                    break
        if st["terminal"]:
            self.terminal = True
            self.stop(f"terminal:{self.state}")
            return None
        outputs = self._outputs(st, env)
        if st["set_vars"]:
            # + 0.0: no negative zero in state (JSON brings it back as 0).
            new_vals = {k: evaluate(node, env) + 0.0 for k, node in st["set_vars"].items()}
            self.vars.update(new_vals)
        if "target_x" in outputs or "target_z" in outputs:
            base = self.target or [float(telemetry.get("target_x", 0.0)), float(telemetry.get("target_z", 0.0))]
            self.target = [float(outputs.get("target_x", base[0])), float(outputs.get("target_z", base[1]))]
        self.tick += 1
        self.state_tick += 1
        return outputs

    def _env(self, telemetry: dict[str, float]) -> dict[str, float]:
        env: dict[str, float] = {}
        for name in CONTROL_PROGRAM_VARS:
            v = telemetry.get(name, 0.0)
            env[name] = _fin(float(v)) if isinstance(v, (int, float)) else 0.0
        env["t_s"] = self.t_s
        env["state_t_s"] = self.state_t_s
        env["tick"] = float(self.tick)
        env.update(self.vars)
        return env

    @staticmethod
    def _outputs(st: dict[str, Any], env: dict[str, float]) -> dict[str, Any]:
        out: dict[str, Any] = {}
        for key, node in st["outputs"].items():
            if key in MAP_OUTPUTS:
                out[key] = {mid: evaluate(sub, env) + 0.0 for mid, sub in node.items()}
                continue
            v = evaluate(node, env) + 0.0
            if key in UNIT_OUTPUTS:
                v = -1.0 if v < -1.0 else (1.0 if v > 1.0 else v)
            elif key in BOOL_OUTPUTS:
                v = v > 0.5
            out[key] = v
        if "dampers" in out:
            out["dampers"] = {k: (v if v > 0.0 else 0.0) for k, v in out["dampers"].items()}
        return out


# ----------------------------------------------------------------------
# Bounded direct actuation (mirror of sanitizeActuateCommand)
# ----------------------------------------------------------------------

ACTUATE_UNIT_KEYS = ("throttle", "steer", "arm_pitch", "scoop_pitch", "scoop_curl")
ACTUATE_BOOL_KEYS = ("dig", "drill", "brake")
ACTUATE_ALLOWED_KEYS = frozenset(ACTUATE_UNIT_KEYS + ACTUATE_BOOL_KEYS + ("drill_speed", "joint_targets", "dampers", "duration_s"))


def sanitize_actuate_command(raw: Any) -> dict[str, Any]:
    """Clamp and check a `machine_actuate` command; raises ValueError listing every problem.

    Same rules as `sanitizeActuateCommand` (worker-protocol.js): unit inputs clamped to [-1, 1],
    `scoop_curl` folded into `scoop_pitch`, booleans (or numbers > 0.5), `duration_s` within
    ACTUATE_LIMITS (default 2 s), and bounded `joint_targets` / `dampers` maps.
    """
    from protocol import ACTUATE_LIMITS

    errors: list[str] = []
    if not isinstance(raw, dict):
        raise ValueError("actuate command must be an object")
    for k in raw:
        if k not in ACTUATE_ALLOWED_KEYS:
            errors.append(f'unknown field "{k}"')
    cmd: dict[str, Any] = {}
    for k in ACTUATE_UNIT_KEYS:
        if k in raw:
            if not _is_number(raw[k]):
                errors.append(f"{k}: finite number required")
            else:
                cmd[k] = max(-1.0, min(1.0, float(raw[k])))
    if "scoop_curl" in cmd:
        cmd.setdefault("scoop_pitch", cmd["scoop_curl"])
        del cmd["scoop_curl"]
    for k in ACTUATE_BOOL_KEYS:
        if k in raw:
            v = raw[k]
            if isinstance(v, bool):
                cmd[k] = v
            elif _is_number(v):
                cmd[k] = float(v) > 0.5
            else:
                errors.append(f"{k}: boolean required")
    if "drill_speed" in raw:
        if not _is_number(raw["drill_speed"]):
            errors.append("drill_speed: finite number in [-1, 1] required")
        else:
            cmd["drill_speed"] = max(-1.0, min(1.0, float(raw["drill_speed"])))
    for key, limit, check, what in (
        ("joint_targets", ACTUATE_LIMITS["max_joint_targets"], lambda v: _is_number(v), "finite number required"),
        ("dampers", ACTUATE_LIMITS["max_dampers_per_call"], lambda v: _is_number(v) and float(v) >= 0.0, "finite number >= 0 required"),
    ):
        if key not in raw:
            continue
        mp = raw[key]
        if not isinstance(mp, dict):
            errors.append(f"{key}: object mapping id -> number required")
            continue
        if len(mp) > limit:
            errors.append(f"{key}: max {limit} entries")
        out: dict[str, float] = {}
        for mid, v in mp.items():
            if not _is_slug(mid):
                errors.append(f"{key}.{mid}: invalid id")
            elif not check(v):
                errors.append(f"{key}.{mid}: {what}")
            else:
                out[mid] = float(v)
        cmd[key] = out
    dur = raw.get("duration_s", ACTUATE_LIMITS["default_duration_s"])
    if not _is_number(dur) or not (ACTUATE_LIMITS["min_duration_s"] <= float(dur) <= ACTUATE_LIMITS["max_duration_s"]):
        errors.append(f"duration_s: must be in [{ACTUATE_LIMITS['min_duration_s']}, {ACTUATE_LIMITS['max_duration_s']}] s")
    else:
        cmd["duration_s"] = float(dur)
    if errors:
        raise ValueError("; ".join(errors))
    return cmd
