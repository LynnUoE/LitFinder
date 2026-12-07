"""
Train the learned ranker (backend/ranker.py) and compare it with the hand-set blend.

Everything runs offline, from files that eval/run_eval.py left behind: the candidate pools in
.cache/ and the relevance labels in qrels.jsonl. No LLM call and no OpenAlex request is made; the
only model that runs is the local cross-encoder, whose scores are cached too.

    python eval/train_ranker.py            # evaluate, write ranker.md and backend/ranker_model.json
    python eval/train_ranker.py --no-save  # evaluate only

Evaluation is leave-one-query-out: the model that ranks a query's candidates never saw a label of
that query. The model that is saved is trained on all of them.
"""
import argparse
import glob
import json
import os
from collections import defaultdict
from datetime import date
from typing import Dict, List, Optional, Sequence, Tuple

import numpy as np
from sklearn.ensemble import HistGradientBoostingRegressor
from sklearn.linear_model import LogisticRegression

import metrics
from common import CACHE_DIR, EVAL_DIR, QRELS_PATH, QUERIES_PATH, read_jsonl, title_key
from ranker import FEATURES, MODEL_PATH, LinearRanker, features
from retrieval import DEFAULT_CROSS_ENCODER, CrossEncoderReranker, Reranker, fuse, paper_text, rerank

TOP_K = 20
MAX_PAIRS = 4000  # Training pairs sampled per query
POOL_YEAR = 2026  # The year the cached pools were fetched, for the age features
RELEVANCE_PATH = os.path.join(CACHE_DIR, "relevance-minilm.json")
# Pool -> (title, the blend that the matching retrieval strategy uses by default: the system to beat)
POOLS = {"keyword+semantic": ("Keyword and semantic recall, fused", "blend, citation weight 0.1"),
         "semantic": ("Semantic recall alone", "blend, citation weight 0.2")}


# ---------------------------------------------------------------------------
# Data
# ---------------------------------------------------------------------------

def load_pools(queries: List[Dict]) -> Dict[str, Dict[str, List[Dict]]]:
    """pool name -> query id -> works, fused as Runner.candidates() fuses them."""
    pools: Dict[str, Dict[str, List[Dict]]] = {name: {} for name in POOLS}
    for q in queries:
        paths = glob.glob(os.path.join(CACHE_DIR, "semantic", f"{q['id']}_*.json"))
        keyword_path = os.path.join(CACHE_DIR, "candidates", f"{q['id']}.json")
        if len(paths) != 1 or not os.path.exists(keyword_path):
            raise SystemExit(f"{q['id']}: no cached candidate pool. Run eval/run_eval.py first (it needs API keys).")
        semantic = json.load(open(paths[0]))["works"]
        keyword = json.load(open(keyword_path))["works"]
        pools["semantic"][q["id"]] = fuse([semantic])
        pools["keyword+semantic"][q["id"]] = fuse([semantic], base=keyword)
    return pools


def load_relevance(queries: List[Dict], pools: Dict[str, Dict[str, List[Dict]]]) -> Dict[str, Dict[str, float]]:
    """query id -> paper text -> cross-encoder score, computed once with the production reranker."""
    cache = json.load(open(RELEVANCE_PATH)) if os.path.exists(RELEVANCE_PATH) else {}
    reranker = None
    for q in queries:
        scores = cache.setdefault(q["id"], {})
        texts = list(dict.fromkeys(paper_text(w) for pool in pools.values() for w in pool[q["id"]]))
        todo = [t for t in texts if t not in scores]
        if todo:
            reranker = reranker or CrossEncoderReranker(DEFAULT_CROSS_ENCODER)
            scores.update(zip(todo, reranker.score(q["query"], todo)))
            print(f"  scored {len(todo)} papers for {q['id']}")
    if reranker:
        json.dump(cache, open(RELEVANCE_PATH, "w"))
    return cache


class CachedReranker(Reranker):
    """Returns the cached cross-encoder scores of one query, so baselines go through retrieval.rerank()."""
    name = "cached"

    def __init__(self, scores: Dict[str, float]):
        self.scores = scores

    def score(self, query: str, docs: List[str]) -> List[float]:
        return [self.scores[d] for d in docs]


class QueryData:
    """
    One query's pool: works, title keys, feature matrix and grades (-1 = not labelled).
    target() gives the grades to train on.
    """

    def __init__(self, q: Dict, works: List[Dict], scores: Dict[str, float], grades: Dict[str, int]):
        self.q, self.works, self.scores, self.grade_of = q, works, scores, grades
        self.keys = [title_key(w.get("title")) for w in works]
        self.relevance = [scores[paper_text(w)] for w in works]
        self.x = np.array(features(q["query"], works, self.relevance, year=POOL_YEAR))
        self.grades = np.array([grades.get(k, -1) for k in self.keys])

    def target(self, unlabelled_as_zero: bool) -> np.ndarray:
        """
        Training grades. A candidate has no label when no evaluated system ranked it in its top 20.
        The metrics count such a paper as not relevant, and by default training does too: a model
        trained on the labelled papers alone never sees the ordinary candidates it must rank low.
        """
        return np.maximum(self.grades, 0) if unlabelled_as_zero else self.grades


# ---------------------------------------------------------------------------
# Models
# ---------------------------------------------------------------------------

def fit_linear(train: Sequence[QueryData], c: float = 1.0, columns: Optional[Sequence[int]] = None,
               unlabelled_as_zero: bool = True) -> Dict:
    """
    Pairwise logistic regression. For every two papers of a query with different grades, the
    difference of their feature vectors is an example of "the first is better". Each query's
    pairs share a total weight of 1, so a query with many candidates doesn't count for more.
    Returns the model as the dictionary LinearRanker reads.
    """
    columns = list(range(len(FEATURES))) if columns is None else list(columns)
    targets = [d.target(unlabelled_as_zero) for d in train]
    used = np.vstack([d.x[t >= 0] for d, t in zip(train, targets)])
    means, scales = used.mean(axis=0), used.std(axis=0)
    scales[scales < 1e-9] = 1.0  # A feature that never varies gets no weight; don't divide by it

    rng = np.random.default_rng(0)
    diffs, weights = [], []
    for d, t in zip(train, targets):
        x = (d.x - means) / scales
        hi, lo = np.nonzero((t[:, None] > t[None, :]) & (t[None, :] >= 0))
        if len(hi) == 0:
            continue
        if len(hi) > MAX_PAIRS:  # A sample is enough, and keeps the fit fast
            keep = rng.choice(len(hi), MAX_PAIRS, replace=False)
            hi, lo = hi[keep], lo[keep]
        diffs.append(x[hi] - x[lo])
        weights.append(np.full(len(hi), 1.0 / len(hi)))
    diffs, weights = np.vstack(diffs)[:, columns], np.concatenate(weights)
    # Each pair twice, once in each order, so the two classes are balanced and no intercept is needed
    model = LogisticRegression(C=c, fit_intercept=False, max_iter=2000)
    model.fit(np.vstack([diffs, -diffs]), np.concatenate([np.ones(len(diffs)), np.zeros(len(diffs))]),
              sample_weight=np.concatenate([weights, weights]) * len(train))
    w = np.zeros(len(FEATURES))
    w[columns] = model.coef_[0]

    # Map the weighted sum to the chance that a paper is graded highly relevant, for display
    raw = np.concatenate([((d.x - means) / scales @ w)[t >= 0] for d, t in zip(train, targets)])
    highly = np.concatenate([t[t >= 0] == 2 for t in targets])
    curve = LogisticRegression(C=1e6, max_iter=2000).fit(raw.reshape(-1, 1), highly)
    return {
        "name": "pairwise-linear",
        "features": list(FEATURES),
        "weights": [round(float(v), 6) for v in w],
        "means": [round(float(v), 6) for v in means],
        "scales": [round(float(v), 6) for v in scales],
        "slope": round(float(curve.coef_[0][0]), 6),
        "intercept": round(float(curve.intercept_[0]), 6),
    }


def fit_trees(train: Sequence[QueryData]) -> HistGradientBoostingRegressor:
    """Gradient-boosted trees predicting the grade of one paper at a time, as a non-linear comparison."""
    x = np.vstack([d.x for d in train])
    y = np.concatenate([d.target(True) for d in train])
    return HistGradientBoostingRegressor(max_depth=3, max_iter=150, learning_rate=0.05, random_state=0).fit(x, y)


# ---------------------------------------------------------------------------
# Evaluation
# ---------------------------------------------------------------------------

def order(d: QueryData, scores: Sequence[float]) -> List[str]:
    """Title keys of the top results; ties keep recall order, as in retrieval.rerank()."""
    ranked = sorted(range(len(d.keys)), key=lambda i: scores[i], reverse=True)
    return [d.keys[i] for i in ranked[:TOP_K]]


def blend(d: QueryData, citation_weight: float) -> List[str]:
    ranked = rerank(d.q["query"], d.works, CachedReranker(d.scores), top_k=TOP_K, citation_weight=citation_weight)
    return [title_key(w.get("title")) for w, _ in ranked]


def evaluate(data: Dict[str, Dict[str, QueryData]], qids: List[str]) -> Tuple[Dict, Dict]:
    """
    Rank every query's pool with every system. Returns pool -> system -> query id -> ranking, and
    the leave-one-query-out linear models (for the weights' spread).
    """
    runs: Dict[str, Dict[str, Dict[str, List[str]]]] = {pool: defaultdict(dict) for pool in data}
    folds = {}
    for held_out in qids:
        # Train on the fused pools of the other queries: they hold the most labels
        train = [data["keyword+semantic"][qid] for qid in qids if qid != held_out]
        linear = LinearRanker(fit_linear(train))
        two = LinearRanker(fit_linear(train, columns=[FEATURES.index(f) for f in ("relevance", "citations_rel")]))
        labelled_only = LinearRanker(fit_linear(train, unlabelled_as_zero=False))
        trees = fit_trees(train)
        folds[held_out] = linear.model
        for pool, by_query in data.items():
            d = by_query[held_out]
            runs[pool]["recall order"][held_out] = d.keys[:TOP_K]
            runs[pool]["cross-encoder"][held_out] = blend(d, 0.0)
            for w in (0.1, 0.2):
                runs[pool][f"blend, citation weight {w}"][held_out] = blend(d, w)
            runs[pool]["learned blend (2 features)"][held_out] = order(d, two.raw(d.x))
            runs[pool]["learned ranker"][held_out] = order(d, linear.raw(d.x))
            runs[pool]["learned ranker, labelled papers only"][held_out] = order(d, labelled_only.raw(d.x))
            runs[pool]["boosted trees"][held_out] = order(d, trees.predict(d.x))
    return runs, folds


def per_query(run: Dict[str, List[str]], queries: List[Dict], qrels: Dict[str, Dict[str, int]]) -> Dict[str, List]:
    out = defaultdict(list)
    for q in queries:
        ranking, grades = run[q["id"]], qrels[q["id"]]
        out["ndcg"].append(metrics.ndcg_at_k(ranking, grades, 10))
        out["p10"].append(metrics.precision_at_k(ranking, grades, 10))
        out["recall"].append(metrics.recall_at_k(ranking, grades, 20))
        out["canonical"].append(metrics.canonical_recall_at_k(ranking, q["canonical"], 20))
        out["judged"].append(sum(1 for k in ranking[:10] if k in grades) / 10)
    return out


def report(runs: Dict, folds: Dict, final: Dict, queries: List[Dict], qrels: Dict, data: Dict) -> str:
    labelled = sum(int((d.grades >= 0).sum()) for d in data["keyword+semantic"].values())
    candidates = sum(len(d.keys) for d in data["keyword+semantic"].values())
    lines = [
        "# Learned ranker results", "",
        f"Generated by `eval/train_ranker.py` on {date.today().isoformat()}: {len(queries)} queries, "
        f"{labelled} labelled papers among {candidates} candidates. Every learned system is evaluated "
        "leave-one-query-out.", ""]
    for pool, (title, baseline) in POOLS.items():
        scores = {system: per_query(run, queries, qrels) for system, run in runs[pool].items()}
        reference = scores[baseline]
        lines += [f"## {title}", "", f"p-values compare each system with `{baseline}`, this strategy's default.", "",
                  "| System | nDCG@10 | P@10 | Recall@20 | Canonical R@20 | Labelled in top 10 | p (nDCG@10) | p (Canonical R@20) |",
                  "|---|---|---|---|---|---|---|---|"]
        for system, s in scores.items():
            same = system == baseline
            p = ["–", "–"] if same else [f"{metrics.paired_randomization_test(s[m], reference[m]):.4f}"
                                         for m in ("ndcg", "canonical")]
            lines.append(f"| {system} | " + " | ".join(
                f"{metrics.mean(s[m]):.3f}" for m in ("ndcg", "p10", "recall", "canonical", "judged")) + f" | {p[0]} | {p[1]} |")
        lines.append("")
    spread = np.array([m["weights"] for m in folds.values()])
    lines += ["## The model", "",
              "Weights of the saved model, for standardized features, with their range over the "
              f"{len(folds)} leave-one-query-out models:", "",
              "| Feature | Weight | Lowest | Highest |", "|---|---|---|---|"]
    for i in sorted(range(len(FEATURES)), key=lambda i: -abs(final["weights"][i])):
        lines.append(f"| `{FEATURES[i]}` | {final['weights'][i]:+.3f} | {spread[:, i].min():+.3f} | {spread[:, i].max():+.3f} |")
    return "\n".join(lines) + "\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--no-save", action="store_true", help="Don't write the model or the report")
    args = parser.parse_args()

    queries = read_jsonl(QUERIES_PATH)
    qrels: Dict[str, Dict[str, int]] = defaultdict(dict)
    for row in read_jsonl(QRELS_PATH):
        qrels[row["qid"]][row["key"]] = row["grade"]
    pools = load_pools(queries)
    relevance = load_relevance(queries, pools)
    data = {pool: {q["id"]: QueryData(q, by_query[q["id"]], relevance[q["id"]], qrels[q["id"]]) for q in queries}
            for pool, by_query in pools.items()}
    qids = [q["id"] for q in queries]

    runs, folds = evaluate(data, qids)
    final = fit_linear([data["keyword+semantic"][qid] for qid in qids])
    final["trained"] = {"queries": len(qids), "date": date.today().isoformat(),
                        "labels": sum(int((d.grades >= 0).sum()) for d in data["keyword+semantic"].values())}
    text = report(runs, folds, final, queries, qrels, data)
    print(text)
    if not args.no_save:
        with open(os.path.join(EVAL_DIR, "ranker.md"), "w", encoding="utf-8") as f:
            f.write(text)
        with open(MODEL_PATH, "w", encoding="utf-8") as f:
            json.dump(final, f, indent=2)
            f.write("\n")
        print(f"Wrote eval/ranker.md and {os.path.relpath(MODEL_PATH)}")


if __name__ == "__main__":
    main()
