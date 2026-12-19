import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { LoginScreen } from '../components/Auth/LoginScreen'
import { useNostrStore } from '../store/nostrStore'

beforeEach(() => {
  useNostrStore.setState({
    publicKey: null, nsec: null, npub: null, profile: null,
  })
})

describe('LoginScreen', () => {
  it('renders the welcome screen with both action buttons', () => {
    render(<LoginScreen />)
    expect(screen.getByText('Create New Account')).toBeInTheDocument()
    expect(screen.getByText('Login with Private Key')).toBeInTheDocument()
  })

  it('shows the new key first and logs in only once it is saved', async () => {
    render(<LoginScreen />)
    await userEvent.click(screen.getByText('Create New Account'))
    expect(await screen.findByText('Your New Keys')).toBeInTheDocument()
    expect(screen.getByText(/Private Key/)).toBeInTheDocument()
    expect(screen.getByText(/Public Key/)).toBeInTheDocument()
    // Logging in here would swap this screen for the app before the key is seen.
    expect(useNostrStore.getState().publicKey).toBeNull()
    await userEvent.click(screen.getByText(/I've saved my key/))
    await waitFor(() => expect(useNostrStore.getState().publicKey).toBeTruthy())
  })

  it('navigates to the import screen', async () => {
    render(<LoginScreen />)
    await userEvent.click(screen.getByText('Login with Private Key'))
    expect(screen.getByPlaceholderText(/nsec1/)).toBeInTheDocument()
    expect(screen.getByText('Import & Login')).toBeInTheDocument()
  })

  it('shows an error for an invalid key on import', async () => {
    render(<LoginScreen />)
    await userEvent.click(screen.getByText('Login with Private Key'))
    const input = screen.getByPlaceholderText(/nsec1/)
    await userEvent.type(input, 'nsec1invalid')
    await userEvent.click(screen.getByText('Import & Login'))
    expect(screen.getByText(/Invalid/)).toBeInTheDocument()
  })

  it('logs in successfully with a valid nsec', async () => {
    const { nsec } = await useNostrStore.getState().generateAndLogin()
    useNostrStore.setState({ publicKey: null, nsec: null, npub: null })

    render(<LoginScreen />)
    await userEvent.click(screen.getByText('Login with Private Key'))
    const input = screen.getByPlaceholderText(/nsec1/)
    // Use fireEvent for long strings (userEvent can be slow)
    fireEvent.change(input, { target: { value: nsec } })
    await userEvent.click(screen.getByText('Import & Login'))
    await waitFor(() => expect(useNostrStore.getState().publicKey).toBeTruthy())
  })

  it('back button returns to the welcome screen', async () => {
    render(<LoginScreen />)
    await userEvent.click(screen.getByText('Login with Private Key'))
    await userEvent.click(screen.getByText('← Back'))
    expect(screen.getByText('Create New Account')).toBeInTheDocument()
  })
})

describe('LoginScreen remote signer', () => {
  it('connects with a bunker URL and shows the signer error', async () => {
    const loginWithBunker = vi.fn(async () => 'Signer rejected the connection')
    useNostrStore.setState({ loginWithBunker })
    render(<LoginScreen />)
    await userEvent.click(screen.getByText('Login with Remote Signer'))
    await userEvent.type(screen.getByPlaceholderText(/bunker:\/\//), 'bunker://abc')
    await userEvent.click(screen.getByText('Connect'))
    expect(loginWithBunker).toHaveBeenCalledWith('bunker://abc', expect.any(Function))
    expect(await screen.findByText('Signer rejected the connection')).toBeInTheDocument()
  })
})
