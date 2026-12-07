# Retrieval Evaluation

A small benchmark for comparing LitFinder's retrieval strategies. Results are in [results.md](results.md).

## Query set

[queries.jsonl](queries.jsonl) holds 32 natural-language research requests. About two thirds are machine-learning topics and the rest come from biology, medicine, materials science, climate and social science. One query includes a date constraint ("published since 2023").

Each query lists 4-5 **canonical papers** picked by hand: well-known papers that anyone reviewing the topic would expect to find, such as DDPM for diffusion models or FedAvg for federated learning. [resolve_canonical.py](resolve_canonical.py) looks each one up in OpenAlex and stores every work with the same title, since OpenAlex often lists a preprint and the published version separately. Two papers are matched by DOI: OpenAlex stores the LoRA paper under the wrong title, and one title search failed on "U.S.".

## Relevance labels

The canonical papers alone would undercount relevant results: a query about federated learning has hundreds of relevant papers, not five. So every paper that any system returns in its top 20 is labelled (**pooling**, as in TREC):

- **Judge:** `gpt-4.1` at temperature 0, with the rubric in [judge.py](judge.py). It is a different model from the one under test (`gpt-4o` by default).
- **Input:** each (query, paper) pair is judged on its own from the title, year and abstract.
- **Grades:** 2 = highly relevant (belongs in a short reading list on the topic), 1 = partially relevant, 0 = not relevant.

Labels are saved in [qrels.jsonl](qrels.jsonl) with the judge's one-sentence reason. Existing labels are never re-judged, so adding a system only labels the papers it newly finds.

Papers are matched by normalized title rather than OpenAlex ID, so a preprint and its published version count as the same paper.

### Can a cheaper judge be used?

[judge_agreement.py](judge_agreement.py) re-labels every pair with another model and compares it with the `gpt-4.1` labels (about 96% of pairs were re-labelled; the rest hit rate limits):

| Judge | Exact agreement | Weighted κ | Kendall τ of system ranking (nDCG@10 / Recall@20) | Relative cost |
|---|---|---|---|---|
| `gpt-4.1-mini` | 85% | 0.86 | 0.84 / 0.87 | ~1/5 |
| `gpt-4.1-nano` | 66% | 0.71 | 0.82 / 0.79 | ~1/20 |

`gpt-4.1-mini` is a reasonable judge for day-to-day iteration: it is a little stricter, but every conclusion in the results holds with its labels. `gpt-4.1-nano` downgrades many highly relevant papers (591 of 1,570) and lowers every system's nDCG@10 by about 0.12. Don't mix judges in one report, since their grading scales differ.

```bash
python eval/judge_agreement.py --model gpt-4.1-mini
python eval/run_eval.py --judge-model gpt-4.1-mini    # label new papers with it
```

## Metrics

| Metric | Meaning |
|---|---|
| nDCG@10 | Ranking quality of the top 10 with graded gains (2^grade − 1), normalized by the best possible ranking of all labelled papers for the query |
| P@10 | Share of the top 10 slots holding a paper graded ≥ 1 (empty slots count as misses) |
| Recall@20 | Share of all papers graded 2 for the query (across every system) that appear in the top 20 |
| Canonical R@20 | Share of the hand-picked canonical papers in the top 20; doesn't depend on the LLM judge |
| p | Paired randomization test on per-query nDCG@10 against the `single_query` baseline |

## Agent reason faithfulness

Each paper the agent recommends comes with a one-sentence reason. [faithfulness.py](faithfulness.py) asks `gpt-4.1` whether the paper's title and abstract support that reason, ignoring whether the paper fits the request:

- **supported:** every claim about the paper is stated in or directly implied by the title or abstract;
- **partially_supported:** the main claim holds, but a detail isn't in the abstract or is overstated;
- **unsupported:** a key claim is missing from the abstract or contradicts it.

Papers without an abstract, or with only a teaser under 100 characters, can't be checked and are counted separately. Verdicts are saved in [faithfulness.jsonl](faithfulness.jsonl) and never re-judged; the summary and every unsupported reason are in [faithfulness.md](faithfulness.md). Agent runs from `.run2` on (`agent-v2*.run2`, `agent-v3`, `agent-v4`) saved reasons.

```bash
python eval/faithfulness.py --systems agent-v2.run2 agent-v2@gpt-4o-mini.run2 agent-v2@gpt-4.1-mini.run2
```

## Learned ranker

The pipeline's last step blends the reranker's score with a citation prior, using a weight set by hand. [train_ranker.py](train_ranker.py) trains a model to do that step, and [ranker.md](ranker.md) has its results. The model is served by `backend/ranker.py` when `RANKER=learned`.

- **Model:** linear, 11 features per candidate: the cross-encoder's score (absolute and relative to the best candidate), the recall score, citations (absolute, relative, per year), age, how many other candidates cite the paper, whether it has an abstract, whether it is a review, and how many of the request's words are in its title.
- **Training:** pairwise logistic regression. Every two candidates of a query with different grades make one example, and each query's pairs weigh the same in total. The weights are saved as JSON, so serving is a dot product and needs no ML library.
- **Evaluation:** leave-one-query-out. Each query is ranked by a model trained on the other 31, on the same cached candidate pools and labels as the systems above, and compared with the hand-set blend through the same `rerank()` code.
- **Unlabelled candidates count as not relevant in training.** Only 42% of the candidates have a label, because only papers that some system ranked in its top 20 were judged. A model trained on the labelled papers alone never sees an ordinary candidate, and ranks them first: nDCG@10 0.58, with unlabelled papers in 41% of its top-10 slots. The metrics already count an unlabelled paper as not relevant, and training now does the same.

What it shows:

- **On the fused keyword + semantic pool, the model gets both goals at once.** nDCG@10 0.930 with canonical recall 0.442. The blend reaches 0.898 and 0.397 at weight 0.1 (p = 0.06 and 0.14 against the model) and 0.880 and 0.417 at weight 0.2 (p = 0.008 for nDCG@10); the cross-encoder alone reaches 0.955 but only 0.088 canonical recall.
- **Learning the blend's own two weights is not enough** (0.866 and 0.430). The gain comes from the other features.
- **On the semantic pool, nothing differs** (0.953 against the blend's 0.963, p = 0.34). About 40 candidates leave little to reorder.
- **Boosted trees fit this pool more closely but transfer worse**: nDCG@10 0.943 on the fused pool with canonical recall 0.303, and 0.916 on the semantic pool, which they were not trained on.

So the blend stays the default, and the learned ranker is an option for `RETRIEVAL_STRATEGY=multi_query` with `SEMANTIC_RECALL=true`. Its limits:

- **Not measured with citation expansion**, which the default strategy uses: expansion fetches papers from OpenAlex, and this evaluation runs offline on the cached pools.
- **The labels come from the hand-set systems' top results.** Counting unlabelled papers as not relevant favours a ranker that agrees with those systems, in training and in scoring. Only 0.3% of the model's top-10 slots hold an unlabelled paper, so few of its choices went unjudged.
- **32 queries.** The feature set was fixed before the first run; treating unlabelled candidates as not relevant was decided after seeing the first result.

```bash
python eval/train_ranker.py            # evaluate, write ranker.md and backend/ranker_model.json
python eval/train_ranker.py --no-save  # evaluate only
```

It needs the cached pools in `.cache/` (from `run_eval.py`), scikit-learn and the cross-encoder, and makes no LLM or OpenAlex request.

## Fair comparisons

- All pipeline systems share one cached LLM query analysis per query, so they differ only in retrieval.
- Systems with the same recall version rerank the same cached candidate pool, so they differ only in the reranker, the citation prior and expansion. The semantic search results are cached once per query; `multi_query+semantic` pools fuse them with the keyword pool exactly as `recall()` does.
- Reported latency covers the whole search (LLM analysis + OpenAlex + reranking), with reranker models loaded beforehand.

## Limitations

- **LLM labels.** The judge is not a human annotator. Spot checks look reasonable, and the canonical papers are a judge-free check, but individual labels can be wrong.
- **Pool bias.** Papers that no system retrieved are never labelled, so Recall@20 is relative to what the evaluated systems found together.
- **Small query set.** With 32 queries, differences of a few nDCG points are within noise; check the p-values.
- **The agent returns fewer results.** It usually recommends 5-10 papers, which caps its P@10 and Recall@20. nDCG@10 is the fairest comparison with the pipelines.
- **Nondeterminism.** The LLM steps are not fully deterministic, and OpenAlex's index changes over time, so reruns won't match exactly. The agents vary most: gpt-4o's two runs (`agent-v2`, `agent-v2.run2`) scored nDCG@10 0.604 and 0.549, with 68% of the top 10 in common.

## Running it

```bash
python eval/run_eval.py                           # run every system, label new papers, write results.md
python eval/run_eval.py --systems multi_query+bge-base --queries q01 q02
python eval/run_eval.py --score-only              # recompute metrics from saved runs and labels
python eval/run_eval.py --systems agent-v2.run2 --pace 20   # wait 20 s between queries (30k tokens/min keys)
```

Runs are saved in `runs/`. Cached LLM analyses, candidate pools and paper texts are saved in `.cache/`, which is not committed.

**Cost of a full run from scratch:**

- **OpenAI:** about US$6, mostly labelling with `gpt-4.1` (about US$4) and the two agent systems (about US$1.5). With `gpt-4.1-mini` as the judge, labelling costs under US$1.
- **OpenAlex:** about 1,100 searches. OpenAlex bills every search against a daily budget; the free budget with an API key is about 1,000 searches a day. Runs resume where they stopped, and runs that hit an OpenAlex error are not saved.
