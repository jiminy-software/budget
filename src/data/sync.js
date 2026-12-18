import { writable } from 'svelte/store'
import database from './database'
import { setError } from './errors'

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
  if (!(await startSync(server))) {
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
    signInNeeded.set(!(await startSync(server)))
  } catch (error) {
    window.addEventListener('online', resumeSync, { once: true })
  }
}

// Resolves to false if nobody is signed in to the server, and rejects if the
// server can't be asked.
const startSync = async (server) => {
  const username = await database.getSessionUsername(server)
  if (!username) {
    return false
  }
  reportSyncProblems(database.startSync(server, username))
  return true
}

// Tells the user only what they can act on. A lost connection says nothing,
// because PouchDB keeps retrying, and offline is normal for this app. A 401
// means the session ended mid-use, which PouchDB stops syncing for, and
// signing in again fixes.
const reportSyncProblems = (sync) => {
  sync
    .on('denied', (error) => setError('Sync was refused', error.message))
    .on('error', (error) => {
      if (error.status === 401) {
        signInNeeded.set(true)
      } else {
        setError('Sync failed', error.message)
      }
    })
}
