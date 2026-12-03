import { describe, expect, it, vi } from 'vitest'
import { copyText } from './clipboard'

describe('copyText', () => {
  it('resolves true when the clipboard accepts the text', async () => {
    await expect(copyText('Deep learning')).resolves.toBe(true)
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('Deep learning')
  })

  it('resolves false when neither the clipboard nor the fallback works', async () => {
    vi.mocked(navigator.clipboard.writeText).mockRejectedValue(new DOMException('Denied', 'NotAllowedError'))
    const execCommand = document.execCommand
    document.execCommand = vi.fn(() => false)
    try {
      await expect(copyText('Deep learning')).resolves.toBe(false)
      expect(document.execCommand).toHaveBeenCalledWith('copy')
      expect(document.querySelector('textarea')).toBeNull()
    } finally {
      document.execCommand = execCommand
    }
  })
})
