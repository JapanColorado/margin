"""Local redaction. Runs on this machine, before any text from an import of Claude's memory is
sent to a model.

It removes what should not leave the machine and what a profile of interests does not need:
secrets (keys, tokens, passwords, private keys), contact details (emails, phone numbers,
addresses on the network), account and card numbers, and names: the account holder's, any
names the learner lists, and names recognisable from their context ("my name is ...",
"Dr ...", a signature, an @handle, a home directory).

Names are the weak point. Without a named-entity model there is no reliable way to recognise
an arbitrary name in running text, so names that appear with no such cue are NOT caught. The
import screen says so, shows every redacted file in full, and lets the learner add names (and
untick files) before anything is sent.
"""

from __future__ import annotations

import re

# Each rule: (category, compiled pattern, replacement). Order matters: secrets before the
# generic long-token rule, emails before handles.
_RULES: list[tuple[str, re.Pattern, str]] = [
    ("private_key", re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----", re.S), "[private key]"),
    ("url", re.compile(r"\bhttps?://([A-Za-z0-9.\-]+)[^\s<>\"')\]]*"), r"[url:\1]"),
    ("secret", re.compile(r"\b(?:sk|pk|rk)-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_\-]{16,}"), "[secret]"),
    ("secret", re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b"), "[secret]"),
    ("secret", re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b"), "[secret]"),
    ("secret", re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b"), "[secret]"),
    ("secret", re.compile(r"\bxox[abprs]-[A-Za-z0-9\-]{10,}\b"), "[secret]"),
    ("secret", re.compile(r"\bAIza[0-9A-Za-z_\-]{35}\b"), "[secret]"),
    ("secret", re.compile(r"\beyJ[A-Za-z0-9_\-]{8,}\.eyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}"), "[secret]"),
    (
        "secret",
        re.compile(r"(?i)\b((?:api[_\- ]?key|secret(?:[_\- ]?key)?|access[_\- ]?token|auth[_\- ]?token|token|passwd|password|pwd|bearer)\b[\"']?\s*[:=]\s*[\"']?)([^\s\"',;\[]{6,})"),
        r"\1[secret]",
    ),
    ("secret", re.compile(r"(?i)\b(bearer\s+)[A-Za-z0-9_\-\.=]{16,}"), r"\1[secret]"),
    ("email", re.compile(r"\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b"), "[email]"),
    ("ip", re.compile(r"\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b"), "[ip]"),
    ("ip", re.compile(r"\b(?:[0-9a-fA-F]{1,4}:){5,7}[0-9a-fA-F]{1,4}\b"), "[ip]"),
    ("card", re.compile(r"\b(?:\d[ \-]?){13,19}\b"), "[number]"),
    ("iban", re.compile(r"\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){3,7}(?: ?[A-Z0-9]{1,4})?\b"), "[iban]"),
    ("phone", re.compile(r"(?<![\w.])\+\d{1,3}[ .\-]?\(?\d[\d .\-()]{6,15}\d(?!\w)"), "[phone]"),
    ("phone", re.compile(r"(?<![\w.])\(\d{2,4}\)[ .\-]?\d{3,4}[ .\-]\d{3,4}(?!\w)"), "[phone]"),
    ("phone", re.compile(r"(?<![\w.])\d{3}[ .\-]\d{3}[ .\-]\d{4}(?!\w)"), "[phone]"),
    ("home_dir", re.compile(r"(?i)(/(?:home|Users)/|[A-Z]:\\Users\\)([^/\\\s]+)"), r"\1[user]"),
    ("handle", re.compile(r"(?<![\w.@])@[A-Za-z0-9_]{3,30}\b"), "[handle]"),
    ("long_token", re.compile(r"\b(?=[A-Za-z0-9+/_\-]*\d)(?=[A-Za-z0-9+/_\-]*[A-Za-z])[A-Za-z0-9+/_\-]{40,}={0,2}"), "[token]"),
    ("long_token", re.compile(r"\b[0-9a-fA-F]{32,}\b"), "[token]"),
]

_NAME = r"[A-Z][a-z]+(?:[-'][A-Z][a-z]+)?"
_NAME_CUES: list[tuple[re.Pattern, str]] = [
    (re.compile(rf"(?i:\b(?:my name is|my name's|i am called|call me|this is)\s+)({_NAME}(?:\s+{_NAME})?)"), "intro"),
    (re.compile(rf"\b(?:Mr|Mrs|Ms|Miss|Mx|Dr|Prof|Professor|Sir|Madam)\.?\s+({_NAME}(?:\s+{_NAME})?)"), "title"),
    (re.compile(rf"(?im)^(?:thanks|thank you|best|regards|best regards|kind regards|cheers|sincerely|yours)[,!]?\s*\n+\s*[\-–—]?\s*({_NAME}(?:\s+{_NAME})?)\s*$"), "signature"),
    (re.compile(rf"(?m)^\s*[\-–—]{{1,2}}\s*({_NAME}(?:\s+{_NAME})?)\s*$"), "signature"),
    (re.compile(rf"(?i:\b(?:my (?:wife|husband|partner|girlfriend|boyfriend|son|daughter|brother|sister|mother|father|mom|mum|dad|boss|manager|colleague|coworker|friend|roommate|professor|teacher|advisor|supervisor|doctor|landlord))\s+)({_NAME})\b"), "relation"),
]
# Words that follow such cues but are not names.
_NOT_NAMES = {"The", "This", "That", "There", "Here", "What", "When", "Where", "Why", "How", "Who", "And", "But", "Not", "Just", "Also", "Then", "Now", "Yes", "No"}


def redact(text: str, names: list[str] | None = None) -> tuple[str, dict[str, int]]:
    """Returns (redacted text, {category: number of replacements})."""
    counts: dict[str, int] = {}

    def bump(cat: str, n: int = 1) -> None:
        if n:
            counts[cat] = counts.get(cat, 0) + n

    for cat, pat, repl in _RULES:
        text, n = pat.subn(repl, text)
        bump(cat, n)

    # Names recognisable from their context, collected first and then removed everywhere.
    found: set[str] = set()
    for pat, _cue in _NAME_CUES:
        for m in pat.finditer(text):
            for part in m.group(1).split():
                if part not in _NOT_NAMES and len(part) >= 3:
                    found.add(part)
    explicit = [n.strip() for n in names or [] if n and len(n.strip()) >= 2]
    for full in explicit:
        found.update(p for p in re.split(r"\s+", full) if len(p) >= 3)
    for name in sorted(found | set(explicit), key=len, reverse=True):
        text, n = re.subn(rf"(?<![A-Za-z]){re.escape(name)}(?![a-z])", "[name]", text, flags=re.I if name in explicit else 0)
        bump("name", n)
    return text, counts
