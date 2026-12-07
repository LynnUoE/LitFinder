"""The learned ranker: its features, the linear model, and how search uses it."""
import json
import math

import pytest

import ranker
from conftest import FakeOpenAlex, make_work
from literature_searcher import LiteratureSearcher, create_literature_searcher
from ranker import FEATURES, LinearRanker, features
from retrieval import Reranker, rerank


def column(rows, name):
    return [row[FEATURES.index(name)] for row in rows]


def model(**weights):
    """A model that weighs only the named features, with no standardization and a plain logistic curve."""
    return {"features": list(FEATURES), "weights": [weights.get(f, 0.0) for f in FEATURES],
            "means": [0.0] * len(FEATURES), "scales": [1.0] * len(FEATURES), "slope": 1.0, "intercept": 0.0}


class FixedScores(Reranker):
    name = "fixed"

    def __init__(self, scores):
        self.scores = scores  # By the title, the first sentence of a paper's text

    def score(self, query, docs):
        return [self.scores[d.split(".")[0]] for d in docs]


def test_features_describe_each_paper_within_its_pool():
    old = {**make_work(1, "Graph neural networks for molecules"), "cited_by_count": 9999, "publication_year": 2016,
           "_rrf": 0.02, "type": "review"}
    new = {**make_work(2, "A benchmark"), "cited_by_count": 0, "publication_year": 2026, "_rrf": 0.04,
           "abstract_inverted_index": None, "referenced_works": [old["id"], old["id"], "https://openalex.org/W9"]}
    rows = features("graph neural networks for the molecules", [old, new], [0.4, 0.8], year=2026)

    assert len(rows) == 2 and all(len(row) == len(FEATURES) for row in rows)
    assert column(rows, "relevance") == [0.4, 0.8] and column(rows, "relevance_rel") == [0.5, 1.0]
    assert column(rows, "recall") == [0.5, 1.0]
    assert column(rows, "citations") == [pytest.approx(math.log1p(9999) / math.log1p(100_000)), 0.0]
    assert column(rows, "citations_rel") == [1.0, 0.0]
    assert column(rows, "citations_per_year") == [pytest.approx(math.log1p(999.9) / math.log1p(10_000)), 0.0]
    assert column(rows, "age") == [pytest.approx(10 / 30), 0.0]
    # One candidate cites the first paper (a repeated reference counts once) out of a pool of two
    assert column(rows, "cited_in_pool") == [pytest.approx(math.log1p(1) / math.log1p(2)), 0.0]
    assert column(rows, "has_abstract") == [1.0, 0.0] and column(rows, "is_review") == [1.0, 0.0]
    # "for" and "the" aren't content words; graph, neural, networks and molecules are
    assert column(rows, "title_overlap") == [1.0, 0.0]


def test_features_survive_missing_fields():
    bare = {"id": "https://openalex.org/W1", "title": None}
    rows = features("", [bare, bare], [0.0, 0.0], year=2026)
    assert rows == [[0.0] * len(FEATURES)] * 2
    assert features("q", [], []) == []
    # A paper dated in the future or long ago stays within the scale
    future = features("q", [{**make_work(1), "publication_year": 2030}, {**make_work(2), "publication_year": 1900}],
                      [0.5, 0.5], year=2026)
    assert column(future, "age") == [0.0, 1.0]


def test_linear_ranker_orders_by_the_weighted_sum_and_scores_within_unit_range():
    works = [{**make_work(1, "Alpha"), "cited_by_count": 0}, {**make_work(2, "Beta"), "cited_by_count": 50_000}]
    by_relevance = LinearRanker(model(relevance=4.0))
    scores = by_relevance.score("q", works, [0.9, 0.1], year=2026)
    assert scores == [pytest.approx(1 / (1 + math.exp(-3.6))), pytest.approx(1 / (1 + math.exp(-0.4)))]
    by_citations = LinearRanker(model(relevance=1.0, citations_rel=5.0))
    low, high = by_citations.score("q", works, [0.9, 0.1], year=2026)
    assert 0.0 < low < high < 1.0


def test_linear_ranker_standardizes_features():
    m = model(relevance=2.0)
    m["means"][0], m["scales"][0], m["slope"], m["intercept"] = 0.5, 0.25, 1.0, 0.0
    assert LinearRanker(m).raw([[0.75] + [0.0] * (len(FEATURES) - 1)]) == [pytest.approx(2.0)]
    m["slope"] = 1000.0  # An extreme weighted sum doesn't overflow
    assert LinearRanker(m).score("q", [make_work(1)], [1.0]) == [pytest.approx(1.0)]


@pytest.mark.parametrize("change, message", [
    (lambda m: m.pop("slope"), "lacks slope"),
    (lambda m: m["features"].reverse(), "different features"),
    (lambda m: m["weights"].pop(), "one weight, mean and scale per feature"),
    (lambda m: m["scales"].__setitem__(0, 0.0), "scale that isn't positive"),
])
def test_linear_ranker_rejects_a_model_it_cannot_use(change, message):
    m = model()
    change(m)
    with pytest.raises(ValueError, match=message):
        LinearRanker(m)


def test_the_shipped_model_matches_the_features():
    shipped = LinearRanker.load()
    assert tuple(shipped.model["features"]) == FEATURES and shipped.name == "pairwise-linear"
    # Trained on every query of eval/; a retrained model must say what it was trained on
    assert shipped.model["trained"]["queries"] >= 32 and shipped.model["trained"]["labels"] > 0
    works = [make_work(1, "Graph neural networks"), {**make_work(2, "Unrelated"), "cited_by_count": 0}]
    relevant, unrelated = shipped.score("graph neural networks", works, [0.95, 0.01], year=2026)
    assert 0.0 <= unrelated < relevant <= 1.0


def test_rerank_lets_the_ranker_set_the_order():
    works = [{**make_work(1, "Alpha"), "cited_by_count": 0}, {**make_work(2, "Beta"), "cited_by_count": 5000}]
    reranker = FixedScores({"Alpha": 0.6, "Beta": 0.5})
    assert [w["title"] for w, _ in rerank("q", works, reranker)] == ["Alpha", "Beta"]

    by_citations = LinearRanker(model(relevance=1.0, citations_rel=3.0))
    ranked = rerank("q", works, reranker, ranker=by_citations)
    assert [w["title"] for w, _ in ranked] == ["Beta", "Alpha"]
    assert ranked[0][1] == pytest.approx(1 / (1 + math.exp(-3.5)))
    # The ranker replaces the citation blend instead of adding to it
    assert rerank("q", works, reranker, ranker=by_citations, citation_weight=0.9) == ranked


def test_rerank_ignores_the_ranker_without_a_reranker():
    works = [{**make_work(1), "_rrf": 0.04}, {**make_work(2), "_rrf": 0.01}]
    ranker_ = LinearRanker(model(citations_rel=9.0))
    assert [s for _, s in rerank("q", works, None, ranker=ranker_)] == [1.0, 0.25]


def test_search_uses_the_ranker():
    works = [{**make_work(1, "Alpha"), "cited_by_count": 0}, {**make_work(2, "Beta"), "cited_by_count": 5000}]
    searcher = LiteratureSearcher("test-key", "test@example.com", retrieval_strategy="multi_query",
                                  reranker=FixedScores({"Alpha": 0.6, "Beta": 0.5}),
                                  ranker=LinearRanker(model(relevance=1.0, citations_rel=3.0)))
    searcher.openalex_client = FakeOpenAlex(works)
    searcher.query_processor.process_query = lambda q: {
        "research_areas": ["Chemistry"], "expertise": ["alpha"], "search_keywords": ["beta"],
        "search_queries": ["alpha beta"]}
    result = searcher.search("alpha beta")
    assert [r["title"] for r in result["results"]] == ["Beta", "Alpha"]
    assert result["results"][0]["relevance_score"] == round(1 / (1 + math.exp(-3.5)), 4)


def test_factory_selects_the_ranker(monkeypatch):
    monkeypatch.setattr("literature_searcher.create_reranker",
                        lambda spec, llm_client=None: None if spec == "none" else FixedScores({}))
    assert create_literature_searcher("k", "e@example.com", reranker="cross-encoder").ranker is None
    assert create_literature_searcher("k", "e@example.com", reranker="cross-encoder", ranker="blend").ranker is None
    learned = create_literature_searcher("k", "e@example.com", reranker="cross-encoder", ranker=" learned ")
    assert isinstance(learned.ranker, LinearRanker)
    with pytest.raises(ValueError, match="needs a reranker"):
        create_literature_searcher("k", "e@example.com", reranker="none", ranker="learned")
    with pytest.raises(ValueError, match="Unknown ranker 'trees'"):
        create_literature_searcher("k", "e@example.com", ranker="trees")


def test_the_server_keeps_the_blend_by_default():
    import api_server
    assert api_server.Config.RANKER == "blend"


def test_training_recovers_a_known_order(tmp_path):
    """Pairwise training on made-up pools: citations decide the grade, so they must get the weight."""
    pytest.importorskip("sklearn")
    import train_ranker

    def pool(qid):
        works = [{**make_work(qid * 100 + n, f"Paper {qid} {n}"), "cited_by_count": 10 ** (n % 5), "_rrf": 0.01}
                 for n in range(30)]
        scores = {f"Paper {qid} {n}. graph neural networks predict molecular properties": 0.5 for n in range(30)}
        # Grade by citations; a third of the pool has no label and counts as not relevant
        grades = {f"paper {qid} {n}": min(2, (n % 5) // 2 + (n % 5 == 4)) for n in range(30) if n % 3}
        return train_ranker.QueryData({"id": f"q{qid}", "query": "molecules"}, works, scores, grades)

    data = [pool(1), pool(2), pool(3)]
    trained = train_ranker.fit_linear(data)
    assert json.loads(json.dumps(trained)) == trained  # Plain numbers, ready to save
    weights = dict(zip(FEATURES, trained["weights"]))
    assert max(weights, key=lambda f: abs(weights[f])).startswith("citations") and trained["slope"] > 0

    held_out = pool(4)
    top = train_ranker.order(held_out, LinearRanker(trained).raw(held_out.x))[:6]
    assert all(held_out.works[held_out.keys.index(k)]["cited_by_count"] >= 1000 for k in top)
    # Leaving the unlabelled papers out changes what the model is trained on
    assert train_ranker.fit_linear(data, unlabelled_as_zero=False)["weights"] != trained["weights"]
    assert ranker.MODEL_PATH.endswith("ranker_model.json")
