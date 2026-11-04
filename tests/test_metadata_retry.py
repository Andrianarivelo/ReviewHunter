"""A busy registry must not turn real DOIs into "not found" (bulk imports hit rate limits)."""
import requests

from doi_hunter_web import metadata


class Reply:
    def __init__(self, status, headers=None):
        self.status_code, self.headers = status, headers or {}

    def json(self):
        return {"message": {"DOI": "10.1234/x", "title": ["Recovered after a rate limit"], "type": "journal-article"}}


def scripted(monkeypatch, replies):
    """Replace requests.get with a script of replies (or exceptions); count calls."""
    calls = []

    def fake_get(url, **kwargs):
        calls.append(url)
        reply = replies[min(len(calls) - 1, len(replies) - 1)]
        if isinstance(reply, Exception):
            raise reply
        return reply

    monkeypatch.setattr(metadata.requests, "get", fake_get)
    monkeypatch.setattr(metadata, "FETCH_RETRY_DELAYS", (0, 0, 0))
    monkeypatch.setattr(metadata.time, "sleep", lambda _: None)
    return calls


def test_rate_limit_then_success_is_retried(monkeypatch):
    calls = scripted(monkeypatch, [Reply(429, {"Retry-After": "2"}), Reply(503), Reply(200)])
    work = metadata.fetch_doi("10.1234/x")
    assert work and work["title"] == "Recovered after a rate limit" and len(calls) == 3


def test_definite_not_found_is_not_retried(monkeypatch):
    calls = scripted(monkeypatch, [Reply(404)])
    assert metadata.fetch_doi("10.1234/missing") is None and len(calls) == 1


def test_network_errors_are_bounded(monkeypatch):
    calls = scripted(monkeypatch, [requests.ConnectionError("offline")])
    assert metadata.fetch_doi("10.1234/x") is None and len(calls) == 4


def test_search_survives_a_rate_limit(monkeypatch):
    """A 429 during a citation search used to return no candidates (silent 'not found')."""
    class Search(Reply):
        def json(self):
            return {"message": {"items": [{"DOI": "10.1234/x", "title": ["Found after retry"], "type": "journal-article"}],
                                "total-results": 1}}

        def raise_for_status(self):
            pass

    calls = scripted(monkeypatch, [Reply(429), Search(200)])
    results = metadata.search_crossref("Found after retry")
    assert [r["title"] for r in results] == ["Found after retry"] and len(calls) == 2
