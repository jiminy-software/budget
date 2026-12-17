import { writable } from 'svelte/store'
import database from './database'

const SERVER_KEY = 'sync.server'
const USERNAME_KEY = 'sync.username'

// True once a device that signed in before finds its session gone. A device
// that never signed in is never asked to.
export const signInNeeded = writable(false)

// What this device last signed in with, to fill in the sign-in form.
export const getSavedSignIn = () => ({
  server: localStorage.getItem(SERVER_KEY) || 'http://localhost:5984',
  username: localStorage.getItem(USERNAME_KEY) || '',
})

// Throws with the server's reason if it refuses. The password is never
// stored: CouchDB's session cookie stands in for it.
export const signIn = async (server, username, password) => {
  await database.signIn(server, username, password)
  if (!(await database.configureSync(server))) {
    throw new Error('The browser did not keep the session from this server.')
  }
  localStorage.setItem(SERVER_KEY, server)
  localStorage.setItem(USERNAME_KEY, username)
  signInNeeded.set(false)
}

// At launch, syncs again if this device signed in before and its session is
// still valid. An unreachable server can't say whether it is, so this tries
// again once the browser is back online.
export const resumeSync = async () => {
  const server = localStorage.getItem(SERVER_KEY)
  if (!server) {
    return
  }
  try {
    signInNeeded.set(!(await database.configureSync(server)))
  } catch (error) {
    window.addEventListener('online', resumeSync, { once: true })
  }
}
