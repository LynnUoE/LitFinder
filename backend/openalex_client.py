from typing import Dict, List, Optional, Union
import requests
import time
from datetime import datetime
from dataclasses import dataclass
import logging
import re
from urllib.parse import quote
import html


def reconstruct_abstract(inverted_index: Optional[Dict[str, List[int]]]) -> Optional[str]:
    """Rebuild abstract text from OpenAlex's abstract_inverted_index ({word: [positions]})."""
    if not inverted_index:
        return None
    positions = [(pos, word) for word, pos_list in inverted_index.items() for pos in pos_list]
    return " ".join(word for _, word in sorted(positions))


@dataclass
class WorkResult:
    """Structured container for work data"""
    title: str
    publication_date: str
    citations: int
    doi: Optional[str]  # Full DOI URL as returned by OpenAlex, e.g. https://doi.org/10.1234/abc
    authors: List[str]
    abstract: Optional[str]
    journal: Optional[str] = None
    source_type: Optional[str] = None  # OpenAlex source type: journal, conference, repository...
    work_type: Optional[str] = None  # OpenAlex work type: article, preprint, review...
    is_open_access: bool = False
    openalex_id: Optional[str] = None  # Short form, e.g. W2741809807
    
    @classmethod
    def from_api_response(cls, data: Dict) -> 'WorkResult':
        """Create WorkResult from API response data"""
        # First ensure data is a dictionary
        if data is None:
            data = {}
        
        # Get title safely
        title = ''
        if data.get('title') is not None:
            title = html.unescape(data.get('title', ''))
        
        # Get authors safely
        authors = []
        for auth in data.get('authorships', []):
            if auth is not None and isinstance(auth, dict):
                author_obj = auth.get('author', {})
                if isinstance(author_obj, dict):
                    display_name = author_obj.get('display_name', '')
                    if display_name:
                        authors.append(display_name)
        
        source = (data.get('primary_location') or {}).get('source') or {}
        
        # Get other fields with safe defaults
        return cls(
            title=title,
            publication_date=data.get('publication_date', ''),
            citations=data.get('cited_by_count', 0),
            doi=data.get('doi'),
            authors=authors,
            abstract=reconstruct_abstract(data.get('abstract_inverted_index')),
            journal=source.get('display_name'),
            source_type=source.get('type'),
            work_type=data.get('type'),
            is_open_access=bool((data.get('open_access') or {}).get('is_oa')),
            openalex_id=(data.get('id') or '').replace('https://openalex.org/', '') or None
        )

@dataclass
class OpenAlexResponse:
    """Data class to store structured API responses"""
    status_code: int
    data: Dict
    error: Optional[str] = None
    meta: Optional[Dict] = None
    
    def get_works(self) -> List[WorkResult]:
        """Extract and structure work results"""
        if self.error or 'results' not in self.data:
            return []
        
        seen_titles = set()
        unique_works = []
        
        for work_data in self.data.get('results', []):
            if work_data is None:
                continue
            
            try:
                work = WorkResult.from_api_response(work_data)
                normalized_title = work.title.lower().strip() if work.title else ""
                if normalized_title and normalized_title not in seen_titles:
                    seen_titles.add(normalized_title)
                    unique_works.append(work)
            except Exception as e:
                # Log the error but continue processing other works
                logging.getLogger('OpenAlexClient').warning(f"Error processing work: {e}")
                continue
                    
        return unique_works

class OpenAlexClient:
    """Client for interacting with the OpenAlex API"""
    
    def __init__(self, email: str, api_key: Optional[str] = None,
                 max_retries: int = 3, rate_limit_delay: float = 1.0, max_retry_wait: float = 30.0,
                 timeout: tuple = (5, 30)):
        self.base_url = "https://api.openalex.org"
        self.email = email
        self.api_key = api_key  # Optional; avoids the anonymous search rate limit
        self.max_retries = max_retries
        self.rate_limit_delay = rate_limit_delay
        # Longest Retry-After worth waiting for. OpenAlex bills requests against a daily
        # budget; when it runs out, Retry-After is the time until the reset (hours).
        self.max_retry_wait = max_retry_wait
        # (connect, read) seconds; without a timeout a stalled connection hangs a search forever
        self.timeout = timeout
        
        self.session = requests.Session()
        self.session.headers.update({
            'User-Agent': f'ResearchCollaborationTool ({email})',
            'Accept': 'application/json'
        })
        
        self.logger = logging.getLogger('OpenAlexClient')
        self.logger.setLevel(logging.INFO)
        
        if not self.logger.handlers:
            handler = logging.StreamHandler()
            formatter = logging.Formatter(
                '%(asctime)s - %(name)s - %(levelname)s - %(message)s'
            )
            handler.setFormatter(formatter)
            self.logger.addHandler(handler)
            # Own handler already prints; don't also bubble up to the root logger (duplicate lines)
            self.logger.propagate = False

    def _redact(self, text: str) -> str:
        """text without the API key: requests puts the whole request URL, key included, in its errors"""
        text = re.sub(r'(api_key=)[^&\s)\'"]+', r'\1[redacted]', text)
        return text.replace(self.api_key, '[redacted]') if self.api_key else text

    def _make_request(
        self,
        endpoint: str,
        params: Optional[Dict] = None,
        method: str = 'GET'
    ) -> OpenAlexResponse:
        """Make an API request with retry logic and rate limiting."""
        url = f"{self.base_url}/{endpoint}"
        if params is None:
            params = {}
        
        params['mailto'] = self.email
        
        for attempt in range(self.max_retries):
            try:
                # Prepare the request
                prepared_request = requests.Request(
                    method, 
                    url,
                    params=params
                ).prepare()
                
                # Log the full URL with parameters (before adding the API key, so it never hits the logs)
                self.logger.info(f"Making API request: {prepared_request.url}")
                
                request_params = {**params, 'api_key': self.api_key} if self.api_key else params
                response = self.session.request(method, url, params=request_params, timeout=self.timeout)
                
                if response.status_code != 200:
                    # Error bodies are not always JSON (e.g. 404 pages); don't let parsing
                    # them look like a network failure and trigger retries
                    try:
                        error_data = response.json() if response.content else {}
                    except ValueError:
                        error_data = {}
                    error_message = self._redact(
                        str(error_data.get('message') or f"HTTP {response.status_code}: {response.text[:200]}"))
                    self.logger.error(f"API Error: {error_message}")
                    
                    if response.status_code == 429:
                        wait_time = float(response.headers.get('Retry-After', self.rate_limit_delay * 2))
                        if wait_time > self.max_retry_wait:
                            return OpenAlexResponse(
                                status_code=429,
                                data={},
                                error=f"OpenAlex daily request budget exhausted; it resets in "
                                      f"{wait_time / 3600:.1f} hours"
                            )
                        self.logger.warning(f"Rate limit exceeded. Waiting {wait_time} seconds.")
                        time.sleep(wait_time)
                        continue
                    
                    return OpenAlexResponse(
                        status_code=response.status_code,
                        data={},
                        error=error_message
                    )
                
                # Try to parse JSON response safely
                try:
                    response_data = response.json()
                except ValueError:
                    return OpenAlexResponse(
                        status_code=response.status_code,
                        data={},
                        error="Invalid JSON response from API"
                    )
                
                return OpenAlexResponse(
                    status_code=response.status_code,
                    data=response_data,
                    meta=response_data.get('meta')
                )
                
            except requests.exceptions.RequestException as e:
                # str(e) can hold the request URL with the API key and the email. Log it redacted, and
                # return only the error type: the error reaches the agent's trace and the API's users.
                self.logger.error(
                    f"Request failed (attempt {attempt + 1}/{self.max_retries}): {self._redact(str(e))}")
                if attempt == self.max_retries - 1:
                    return OpenAlexResponse(
                        status_code=getattr(e.response, 'status_code', 500),
                        data={},
                        error=f"Request to OpenAlex failed ({type(e).__name__})"
                    )
                time.sleep(self.rate_limit_delay * (attempt + 1))
            except Exception as e:
                self.logger.error(f"Unexpected error during API request: {self._redact(str(e))}")
                return OpenAlexResponse(
                    status_code=500,
                    data={},
                    error=f"Unexpected error in the request to OpenAlex ({type(e).__name__})"
                )
            
            time.sleep(self.rate_limit_delay)
        
        # Every attempt was rate limited
        return OpenAlexResponse(
            status_code=429,
            data={},
            error=f"Rate limit exceeded after {self.max_retries} attempts"
        )
    
    def search_works(
        self,
        query: str,
        from_year: Optional[int] = None,
        to_year: Optional[int] = None,
        page: int = 1,
        per_page: int = 25,
        sort: Optional[str] = None,
        min_citations: Optional[int] = None,
        filter_string: Optional[str] = None,
        semantic: bool = False
    ) -> OpenAlexResponse:
        """
        Search for works in OpenAlex.

        semantic=True uses OpenAlex's semantic (embedding) search instead of
        keyword search: it matches meaning rather than words, returns at most
        50 results, ignores `sort`, and doesn't support the citation filter,
        so min_citations must be applied by the caller.
        """
        params = {
            'page': page,
            'per-page': min(per_page, 50 if semantic else 200)
        }
        
        # Add search query if provided
        if query and semantic:
            params['search.semantic'] = query[:2000]  # Longer input is truncated by OpenAlex
        elif query:
            params['search'] = query
        
        # Build filter parts
        filter_parts = []
        
        # Add direct filter string if provided
        if filter_string:
            filter_parts.append(filter_string)
        
        if from_year is not None or to_year is not None:
            year_range = f"{from_year or ''}-{to_year or ''}"
            filter_parts.append(f"publication_year:{year_range}")
        
        if min_citations is not None and not semantic:
            # OpenAlex reads cited_by_count:N as "exactly N"; we want "at least N"
            filter_parts.append(f"cited_by_count:>{min_citations - 1}")
        
        if filter_parts:
            params['filter'] = ','.join(filter_parts)
            
        if sort and not semantic:
            params['sort'] = sort
        
        return self._make_request('works', params)

    def search_works_by_doi(self, doi: str) -> OpenAlexResponse:
        """
        Search for works by DOI
        
        Args:
            doi: Digital Object Identifier
            
        Returns:
            OpenAlex API response
        """
        # URL encode the DOI to handle special characters
        encoded_doi = quote(doi)
        params = {
            'filter': f'doi:{encoded_doi}',
            'per-page': 1  # We only need the first match
        }
        
        return self._make_request('works', params)

    def get_work(self, work_id: str) -> OpenAlexResponse:
        """
        Get details for a specific work by ID
        
        Args:
            work_id: OpenAlex work identifier
            
        Returns:
            OpenAlex API response
        """
        # Accept OpenAlex IDs (W123, https://openalex.org/W123) and DOIs (https://doi.org/10.x, 10.x)
        if work_id.startswith('https://doi.org/'):
            work_id = f"doi:{work_id[len('https://doi.org/'):]}"
        elif work_id.startswith('10.'):
            work_id = f"doi:{work_id}"
        elif work_id.startswith('https://openalex.org/'):
            work_id = work_id.replace('https://openalex.org/', '')
        elif not work_id.startswith('W'):
            work_id = f"W{work_id}"
        
        return self._make_request(f'works/{work_id}')
    
    def search_authors(self, query: str, per_page: int = 10) -> OpenAlexResponse:
        """Search for authors by name."""
        return self._make_request('authors', {'search': query, 'per-page': min(per_page, 200)})

def create_client(email: str, api_key: Optional[str] = None) -> OpenAlexClient:
    """Factory function to create an OpenAlexClient instance."""
    return OpenAlexClient(email, api_key)

# Example usage
if __name__ == "__main__":
    client = create_client("your-email@example.com")
    
    response = client.search_works(
        query="artificial intelligence",
        from_year=2023,
        to_year=2024,
        sort="relevance_score:desc",
        per_page=10,
        #min_citations = 100  # Set minimum citations threshold
    )
    
    if not response.error:
        print("\nHighly Cited AI Papers (2023-2024):")
        print("-" * 50)
        
        for work in response.get_works():
            print(f"Title: {work.title}")
            print(f"Publication Date: {work.publication_date}")
            print(f"Citations: {work.citations}")
            if work.doi:
                print(f"DOI: {work.doi}")
            if work.authors:
                authors_display = (
                    f"Authors: {', '.join(work.authors[:3])}"
                    f"{' and others' if len(work.authors) > 3 else ''}"
                )
                
            print("-" * 50)
    else:
        print(f"Error: {response.error}")