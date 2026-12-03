import { screen } from '@testing-library/react'
import { useNavigate } from 'react-router'
import { describe, expect, it } from 'vitest'
import { renderPage } from '../test/renderPage'
import { AUTH_ERROR_MESSAGES, AuthErrorNotice } from './AuthErrorNotice'

function GoElsewhere() {
  const navigate = useNavigate()
  return (
    <button type="button" onClick={() => navigate('/saved')}>
      Go
    </button>
  )
}

describe('AuthErrorNotice', () => {
  it.each(Object.entries(AUTH_ERROR_MESSAGES))('explains auth_error=%s', (code, message) => {
    renderPage(<AuthErrorNotice />, { route: `/?auth_error=${code}` })
    expect(screen.getByRole('alert')).toHaveTextContent(message)
  })

  it('takes the parameter out of the URL, replacing the entry, and keeps the rest', () => {
    const { location } = renderPage(<AuthErrorNotice />, { route: '/?auth_error=denied&q=x', state: { a: 1 } })
    expect(location()).toMatchObject({ pathname: '/', search: '?q=x', state: { a: 1 } })
    expect(screen.getByRole('alert')).toHaveTextContent('Sign-in was cancelled.')
  })

  it('says something useful for a reason it does not know', () => {
    renderPage(<AuthErrorNotice />, { route: '/?auth_error=%3Cscript%3E' })
    expect(screen.getByRole('alert')).toHaveTextContent("Sign-in didn't work. Please try again.")
  })

  it('goes with the next navigation', async () => {
    const { user } = renderPage(
      <>
        <AuthErrorNotice />
        <GoElsewhere />
      </>,
      { route: '/?auth_error=provider' },
    )
    expect(screen.getByRole('alert')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Go' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('can be dismissed', async () => {
    const { user } = renderPage(<AuthErrorNotice />, { route: '/?auth_error=expired' })
    await user.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shows nothing without auth_error', () => {
    const { location } = renderPage(<AuthErrorNotice />, { route: '/?q=x' })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(location().search).toBe('?q=x')
  })
})
