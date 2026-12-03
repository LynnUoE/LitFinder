import { fireEvent, screen, within } from '@testing-library/react'
import { useRef } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { renderPage } from '../test/renderPage'
import { SearchForm, type SearchFormHandle } from './SearchForm'

const box = () => screen.getByRole('textbox', { name: "Describe the research you're looking for" })
const modeButton = (name: 'Search' | 'Agent') =>
  within(screen.getByRole('group', { name: 'Search mode' })).getByRole('button', { name })
// The mode switch has a "Search" button too
const submitButton = () =>
  screen.getAllByRole('button', { name: 'Search' }).find((button) => (button as HTMLButtonElement).type === 'submit')!
const filtersToggle = () => screen.getByRole('button', { name: /^Filters/ })

describe('SearchForm', () => {
  it('asks for a few words before searching, and typing clears the message', async () => {
    const { user, location } = renderPage(<SearchForm />)
    await user.type(box(), 'ai')
    await user.click(submitButton())
    expect(screen.getByRole('alert')).toHaveTextContent('Describe what you are looking for in a few words first.')
    expect(box()).toHaveFocus()
    expect(location().pathname).toBe('/')

    await user.type(box(), 's')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('puts a repeated message in the alert again, so it is announced again', async () => {
    const { user } = renderPage(<SearchForm />)
    await user.click(submitButton())
    const first = within(screen.getByRole('alert')).getByText('Describe what you are looking for in a few words first.')
    await user.click(submitButton())
    const second = within(screen.getByRole('alert')).getByText('Describe what you are looking for in a few words first.')
    expect(second).not.toBe(first)
  })

  it('rejects a "from" year after the "to" year', async () => {
    const { user, location } = renderPage(<SearchForm />)
    await user.type(box(), 'graph neural networks')
    await user.click(filtersToggle())
    await user.type(screen.getByLabelText('From year'), '2020')
    await user.type(screen.getByLabelText('To year'), '2010')
    await user.click(submitButton())
    expect(screen.getByRole('alert')).toHaveTextContent('"From year" is after "To year".')
    expect(location().pathname).toBe('/')
  })

  it('opens the results page with the search and its filters in the URL', async () => {
    const { user, location } = renderPage(<SearchForm />)
    await user.type(box(), '  graph neural networks ')
    await user.click(filtersToggle())
    expect(filtersToggle()).toHaveAttribute('aria-expanded', 'true')
    await user.type(screen.getByLabelText('From year'), '2019')
    await user.type(screen.getByLabelText('Min. citations'), '0')
    await user.selectOptions(screen.getByLabelText('Type'), 'Review')
    await user.click(screen.getByLabelText('Open access only'))
    await user.click(submitButton())
    expect(location().pathname).toBe('/results')
    expect(location().search).toBe('?q=graph+neural+networks&from=2019&type=review&oa=1')
  })

  it('counts the filters that are set on the Filters button', async () => {
    const { user } = renderPage(<SearchForm />)
    expect(filtersToggle()).toHaveTextContent(/^Filters$/)
    await user.click(filtersToggle())
    await user.type(screen.getByLabelText('To year'), '2024')
    await user.click(screen.getByLabelText('Open access only'))
    expect(filtersToggle()).toHaveTextContent('Filters · 2')
    // 0 citations is no filter
    await user.type(screen.getByLabelText('Min. citations'), '0')
    expect(filtersToggle()).toHaveTextContent('Filters · 2')
  })

  it('agent mode disables and closes the filters, reports the mode, and drops the filters from the URL', async () => {
    const onModeChange = vi.fn()
    const { user, location } = renderPage(<SearchForm onModeChange={onModeChange} />)
    expect(modeButton('Search')).toHaveAttribute('aria-pressed', 'true')
    await user.click(filtersToggle())
    await user.type(screen.getByLabelText('From year'), '2020')

    await user.click(modeButton('Agent'))
    expect(onModeChange).toHaveBeenLastCalledWith('agent')
    expect(modeButton('Agent')).toHaveAttribute('aria-pressed', 'true')
    expect(modeButton('Search')).toHaveAttribute('aria-pressed', 'false')
    expect(filtersToggle()).toBeDisabled()
    expect(filtersToggle()).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByLabelText('From year').closest('.filters-panel')).not.toBeVisible()
    // The values are kept, and still counted
    expect(filtersToggle()).toHaveTextContent('Filters · 1')

    await user.type(box(), 'Who works on LLM hallucination detection?')
    await user.click(submitButton())
    expect(location().search).toBe('?q=Who+works+on+LLM+hallucination+detection%3F&mode=agent')

    await user.click(modeButton('Search'))
    expect(onModeChange).toHaveBeenLastCalledWith('search')
    expect(filtersToggle()).toBeEnabled()
  })

  it.each(['Meta', 'Control'])('submits with %s+Enter; plain Enter adds a line on the home page box', async (key) => {
    const { user, location } = renderPage(<SearchForm />)
    await user.type(box(), 'graph neural networks{Enter}for molecules')
    expect(box()).toHaveValue('graph neural networks\nfor molecules')
    expect(location().pathname).toBe('/')

    await user.keyboard(`{${key}>}{Enter}{/${key}}`)
    expect(location().search).toBe('?q=graph+neural+networks%0Afor+molecules')
  })

  it('submits with plain Enter on the compact box; Shift+Enter adds a line', async () => {
    const { user, location } = renderPage(<SearchForm compact />)
    expect(box()).toHaveAttribute('rows', '1')
    await user.type(box(), 'speculative decoding{Shift>}{Enter}{/Shift}in LLMs')
    expect(box()).toHaveValue('speculative decoding\nin LLMs')
    expect(location().pathname).toBe('/')
    await user.keyboard('{Enter}')
    expect(location().pathname).toBe('/results')
  })

  it('never submits on the Enter that confirms an IME candidate', async () => {
    const { user, location } = renderPage(<SearchForm compact />)
    await user.type(box(), '图神经网络')

    // Chrome and Firefox: the keydown arrives while composing
    fireEvent.keyDown(box(), { key: 'Enter', isComposing: true })
    fireEvent.keyDown(box(), { key: 'Enter', isComposing: true, metaKey: true })
    // Safari: after compositionend, with isComposing false but keyCode 229
    fireEvent.keyDown(box(), { key: 'Enter', keyCode: 229 })
    fireEvent.keyDown(box(), { key: 'Enter', keyCode: 229, ctrlKey: true })
    expect(location().pathname).toBe('/')

    // The same Enter outside a composition searches
    fireEvent.keyDown(box(), { key: 'Enter', keyCode: 13 })
    expect(location().pathname).toBe('/results')
    expect(location().search).toBe(`?q=${encodeURIComponent('图神经网络')}`)
  })

  it('setQuery fills the box and switches mode without searching', async () => {
    function Harness() {
      const form = useRef<SearchFormHandle>(null)
      return (
        <>
          <SearchForm ref={form} />
          <button type="button" onClick={() => form.current?.setQuery('Microplastic pollution in rivers', 'agent')}>
            Fill
          </button>
        </>
      )
    }
    const { user, location } = renderPage(<Harness />)
    await user.click(screen.getByRole('button', { name: 'Fill' }))
    expect(box()).toHaveValue('Microplastic pollution in rivers')
    expect(box()).toHaveFocus()
    expect(modeButton('Agent')).toHaveAttribute('aria-pressed', 'true')
    expect(location().pathname).toBe('/')
  })

  it('prefills a search; a type it does not offer shows as "Any type"', () => {
    renderPage(
      <SearchForm
        compact
        initial={{ query: 'graph neural networks', mode: 'search', fromYear: 2018, minCitations: 50, type: 'dataset', openAccess: true }}
      />,
    )
    expect(box()).toHaveValue('graph neural networks')
    expect(screen.getByLabelText('From year')).toHaveValue(2018)
    expect(screen.getByLabelText('To year')).toHaveValue(null)
    expect(screen.getByLabelText('Min. citations')).toHaveValue(50)
    expect(screen.getByLabelText('Type')).toHaveValue('')
    expect(screen.getByLabelText('Open access only')).toBeChecked()
    expect(filtersToggle()).toHaveTextContent('Filters · 3')
  })

  it('shows a notice under the box until the visitor types', async () => {
    const { user } = renderPage(<SearchForm notice={<p>Server status</p>} />)
    expect(screen.getByText('Server status')).toBeVisible()
    await user.type(box(), 'x')
    expect(screen.getByText('Server status')).not.toBeVisible()
  })
})
