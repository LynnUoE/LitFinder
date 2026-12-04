/**
 * Canned API responses, shaped exactly like the backend's. Copy one (structuredClone) before
 * changing it in a test.
 */
import type {
  AgentResult,
  AnalysisResult,
  Collection,
  HistoryEntry,
  Me,
  Paper,
  PublicationResult,
  SavedIdsResult,
  SavedPaper,
  SearchResult,
} from '../api/types'

const attention: Paper = {
  id: 'W2963403868',
  title: 'Attention Is All You Need',
  authors: ['Ashish Vaswani', 'Noam Shazeer', 'Niki Parmar', 'Jakob Uszkoreit', 'Llion Jones'],
  publication_date: '2017-06-12',
  journal: 'Advances in Neural Information Processing Systems',
  abstract:
    'The dominant sequence transduction models are based on complex recurrent or convolutional neural networks. ' +
    'We propose a new simple network architecture, the Transformer, based solely on attention mechanisms.',
  doi: 'https://doi.org/10.48550/arxiv.1706.03762',
  citations: 61234,
  open_access: true,
  type: 'conference-paper',
  topic_matches: { 'Natural Language Processing Techniques': 0.99, 'Topic Modeling': 0.97 },
  relevance_score: 0.94,
  analysis: null,
  url: 'https://doi.org/10.48550/arxiv.1706.03762',
}

const speculative: Paper = {
  id: 'W4318588710',
  title: 'Fast Inference from Transformers via Speculative Decoding',
  authors: ['Yaniv Leviathan', 'Matan Kalman', 'Yossi Matias'],
  publication_date: '2023-07-23',
  journal: 'International Conference on Machine Learning',
  abstract:
    'Inference from large autoregressive models like Transformers is slow. We introduce speculative decoding, ' +
    'an algorithm to sample from autoregressive models faster without any changes to the outputs.',
  doi: null,
  citations: 412,
  open_access: false,
  type: 'journal-article',
  topic_matches: { 'Natural Language Processing Techniques': 0.98 },
  relevance_score: 0.91,
  analysis: null,
  url: null,
}

const medusa: Paper = {
  id: 'W4391136507',
  title: 'Medusa: Simple LLM Inference Acceleration Framework with Multiple Decoding Heads',
  authors: ['Tianle Cai', 'Yuhong Li', 'Zhengyang Geng', 'Hongwu Peng', 'Jason D. Lee', 'Deming Chen', 'Tri Dao'],
  publication_date: '2024-01-19',
  journal: null,
  abstract: null,
  doi: 'https://doi.org/10.48550/arxiv.2401.10774',
  citations: 1,
  open_access: true,
  type: 'preprint',
  topic_matches: {},
  relevance_score: 0.72,
  analysis: null,
  url: 'https://doi.org/10.48550/arxiv.2401.10774',
}

/** POST /api/search */
export const searchResult: SearchResult = {
  status: 'success',
  original_query: 'Speculative decoding to speed up large language model inference',
  structured_query: {
    research_areas: ['Natural Language Processing'],
    specific_topics: ['speculative decoding', 'LLM inference acceleration'],
    temporal_context: '',
  },
  results: [speculative, medusa, attention],
  metadata: {
    total_results: 87,
    returned_results: 3,
    from_year: null,
    to_year: 2026,
    recall: {
      strategy: 'semantic',
      queries: [],
      semantic_query: 'Speculative decoding to speed up large language model inference',
      citation_expansion: true,
    },
    processing_time: 4.83,
  },
  response_time: 4.85,
}

/** POST /api/agent-search */
export const agentResult: AgentResult = {
  status: 'success',
  original_query: 'Who leads the work on speculative decoding for LLM inference, and what are their key papers?',
  summary:
    'Speculative decoding drafts several tokens with a cheap model and verifies them in one pass of the large ' +
    'model, so the output distribution is unchanged. The papers below introduced it and the architecture it speeds up.',
  results: [
    {
      ...speculative,
      relevance_score: 1,
      agent_reason: 'Introduces speculative decoding and proves the outputs are unchanged.',
    },
    { ...attention, relevance_score: 0.5, agent_reason: 'The Transformer architecture that speculative decoding accelerates.' },
  ],
  authors: [
    {
      author_id: 'A5023888391',
      name: 'Yaniv Leviathan',
      institution: 'Google',
      works_count: 31,
      citations: 2210,
      h_index: 12,
      top_topics: ['Natural Language Processing Techniques', 'Topic Modeling'],
      reason: 'First author of the speculative decoding paper.',
    },
    {
      author_id: 'A5011223344',
      name: 'Tri Dao',
      institution: null,
      works_count: 48,
      citations: 5120,
      h_index: null,
      top_topics: [],
      reason: 'Works on fast inference, including multi-head decoding.',
    },
  ],
  agent: {
    model: 'gpt-4o',
    steps: 3,
    trace: [
      {
        step: 1,
        tool: 'search_papers',
        arguments: {
          query: 'speculative decoding LLM inference',
          from_year: 2022,
          to_year: null,
          min_citations: null,
          sort: 'citations',
          limit: 10,
        },
        result: '8 papers',
        duration_ms: 1432,
      },
      {
        step: 1,
        tool: 'search_authors',
        arguments: { name: 'Yaniv Leviathan', limit: 5 },
        result: '1 authors',
        duration_ms: 611,
      },
      {
        step: 2,
        tool: 'get_paper',
        arguments: { paper_id: 'W4318588710' },
        result: 'Fast Inference from Transformers via Speculative Decoding',
        duration_ms: 388,
      },
      {
        step: 2,
        tool: 'get_author_papers',
        arguments: '{"author_id": "A50112',
        result: 'error: arguments are not valid JSON',
        duration_ms: 0,
      },
    ],
    usage: { prompt_tokens: 18234, completion_tokens: 1290, llm_calls: 3 },
    dropped_ids: [],
    remapped_ids: [],
  },
  metadata: { total_results: 2, processing_time: 27.41 },
  response_time: 27.43,
}

/** GET /api/publication/:id */
export const publicationResult: PublicationResult = {
  status: 'success',
  publication: { ...attention, relevance_score: 1 },
  references: [
    {
      id: 'W2130942839',
      title: 'Long Short-Term Memory',
      authors: ['Sepp Hochreiter', 'Jürgen Schmidhuber'],
      publication_date: '1997-11-01',
      journal: 'Neural Computation',
      citations: 90211,
    },
    {
      id: 'W2964308564',
      title: 'Neural Machine Translation by Jointly Learning to Align and Translate',
      authors: ['Dzmitry Bahdanau', 'Kyunghyun Cho', 'Yoshua Bengio'],
      publication_date: '2014-09-01',
      journal: null,
      citations: 27018,
    },
    {
      id: 'W1902237438',
      title: 'Sequence to Sequence Learning with Neural Networks',
      authors: ['Ilya Sutskever', 'Oriol Vinyals', 'Quoc V. Le'],
      publication_date: '2014-09-10',
      journal: 'Advances in Neural Information Processing Systems',
      citations: 21540,
    },
  ],
  response_time: 0.62,
}

/** GET /api/publication/:id/analyze */
export const analysisResult: AnalysisResult = {
  status: 'success',
  publication_id: 'W2963403868',
  analysis: {
    primary_topics: ['Sequence transduction', 'Attention mechanisms'],
    key_findings: [
      'A model built only from attention layers matches or beats recurrent and convolutional models on translation.',
      'Training parallelises far better, cutting training time substantially.',
    ],
    methodology: ['Encoder-decoder architecture with multi-head self-attention', 'Evaluation on WMT 2014 translation'],
    practical_applications: ['Machine translation', 'Any sequence modelling task'],
    technical_complexity: 4,
    citation_context: 'Cite it as the origin of the Transformer architecture.',
    knowledge_gaps: ['Quadratic cost of attention in the sequence length'],
    temporal_context: 'Foundational work from 2017',
    timestamp: '2026-12-02T10:00:00',
  },
  response_time: 3.12,
}

/** GET /api/me: accounts not configured */
export const meDisabled: Me = {
  status: 'success',
  accounts_enabled: false,
  providers: [],
  user: null,
  csrf_token: null,
}

/** GET /api/me: accounts on, nobody signed in */
export const meSignedOut: Me = {
  status: 'success',
  accounts_enabled: true,
  providers: ['github', 'google'],
  user: null,
  csrf_token: null,
}

/** GET /api/me: signed in with GitHub */
export const meGithub: Me = {
  status: 'success',
  accounts_enabled: true,
  providers: ['github', 'google'],
  user: {
    id: 1,
    name: 'Ada Lovelace',
    login: 'ada',
    provider: 'github',
    avatar_url: 'https://avatars.githubusercontent.com/u/1',
    created_at: '2026-12-02T10:00:00+00:00',
  },
  csrf_token: 'test-csrf-token',
}

/** GET /api/me: signed in with Google */
export const meGoogle: Me = {
  status: 'success',
  accounts_enabled: true,
  providers: ['github', 'google'],
  user: {
    id: 2,
    name: 'Grace Hopper',
    login: null,
    provider: 'google',
    avatar_url: 'https://lh3.googleusercontent.com/a/test',
    created_at: '2026-12-02T11:00:00+00:00',
  },
  csrf_token: 'test-csrf-token-2',
}

// ---------------------------------------------------------------- the signed-in user's library

/** A SavedPaper as GET /api/saved returns it: the paper's snapshot fields only */
export function savedPaper(paper: Paper, savedId: number, collectionIds: number[] = []): SavedPaper {
  const { id, title, authors, publication_date, journal, abstract, doi, url, citations, open_access, type } = paper
  return {
    saved_id: savedId,
    paper_id: id,
    saved_at: `2026-12-0${(savedId % 9) + 1}T10:00:00+00:00`,
    collection_ids: collectionIds,
    paper: { id, title, authors, publication_date, journal, abstract, doi, url, citations, open_access, type },
  }
}

/** GET /api/saved/ids for these saved papers */
export function savedIdsOf(...saved: SavedPaper[]): SavedIdsResult {
  return { status: 'success', saved: saved.map(({ saved_id, paper_id }) => ({ saved_id, paper_id })) }
}

export function collection(id: number, name: string, paperCount = 0): Collection {
  return { id, name, paper_count: paperCount, created_at: '2026-12-02T10:00:00+00:00' }
}

export function historyEntry(id: number, query: string, extra: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    id,
    mode: 'search',
    query,
    filters: {},
    result_count: 20,
    agent_run_id: null,
    created_at: '2026-12-02T10:00:00+00:00',
    ...extra,
  }
}
