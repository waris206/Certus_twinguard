import { createContext, useContext, useEffect, useMemo, useReducer, useState, useSyncExternalStore } from 'react'
import { ACTIONS, CONNECTION_STATUS, initialSmartHomeState, smartHomeReducer } from './smartHomeState'
import { getAdminToken, setAdminToken, subscribeAdminToken } from './adminToken'
import { connectTwin, createRegistryClient } from '../services/deviceService'

const StateContext = createContext(null)
const ApiContext = createContext(null)
const AccessContext = createContext(null)

const SWEEP_MS = 1000
const CONFIG_REFRESH_MS = 10_000

export function SmartHomeProvider({ children }) {
  const [state, dispatch] = useReducer(smartHomeReducer, initialSmartHomeState)
  const [unlockOpen, setUnlockOpen] = useState(false)
  const token = useSyncExternalStore(subscribeAdminToken, getAdminToken)

  const api = useMemo(
    () =>
      createRegistryClient({
        getToken: getAdminToken,
        onUnauthorized: () => {
          setAdminToken('')
          setUnlockOpen(true)
        },
      }),
    [],
  )

  useEffect(
    () =>
      connectTwin({
        onStatus: (status) => dispatch({ type: ACTIONS.CONNECTION_STATUS, payload: { status } }),
        onMessage: (message) => {
          const now = Date.now()
          switch (message.type) {
            case 'snapshot':
              return dispatch({ type: ACTIONS.SNAPSHOT, payload: message, now })
            case 'readings':
              return dispatch({ type: ACTIONS.READINGS, payload: message, now })
            case 'device':
              return dispatch({ type: ACTIONS.DEVICE, payload: message, now })
            case 'removed':
              return dispatch({ type: ACTIONS.REMOVED, payload: message, now })
          }
        },
      }),
    [],
  )

  // Marks sensors that went quiet, so a dead node never keeps showing its last number as live.
  useEffect(() => {
    const timer = setInterval(() => dispatch({ type: ACTIONS.SWEEP, now: Date.now() }), SWEEP_MS)
    return () => clearInterval(timer)
  }, [])

  // The WebSocket snapshot carries the config once; this keeps broker / admission status fresh.
  const online = state.connection.status === CONNECTION_STATUS.ONLINE
  useEffect(() => {
    if (!online) return undefined
    let cancelled = false
    const refresh = () =>
      api.fetchConfig().then((result) => {
        if (!cancelled && result.ok) dispatch({ type: ACTIONS.CONFIG, payload: result.data })
      })
    const timer = setInterval(refresh, CONFIG_REFRESH_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [api, online])

  const access = useMemo(
    () => ({
      canEdit: Boolean(state.config) && (!state.config.adminProtected || Boolean(token)),
      locked: Boolean(state.config?.adminProtected),
      hasToken: Boolean(token),
      unlockOpen,
      openUnlock: () => setUnlockOpen(true),
      closeUnlock: () => setUnlockOpen(false),
      lock: () => setAdminToken(''),
      unlockWith: (value) => {
        setAdminToken(value)
        setUnlockOpen(false)
      },
    }),
    [state.config, token, unlockOpen],
  )

  return (
    <StateContext.Provider value={state}>
      <ApiContext.Provider value={api}>
        <AccessContext.Provider value={access}>{children}</AccessContext.Provider>
      </ApiContext.Provider>
    </StateContext.Provider>
  )
}

function need(value, name) {
  if (!value) throw new Error(`${name} must be used inside <SmartHomeProvider>`)
  return value
}

/** Read-only twin state: all the 3D components and the dashboard consume. */
export const useSmartHome = () => need(useContext(StateContext), 'useSmartHome')
/** REST calls that change the registry. */
export const useTwinApi = () => need(useContext(ApiContext), 'useTwinApi')
/** Whether this tab may edit the home, and the unlock dialog controls. */
export const useAccess = () => need(useContext(AccessContext), 'useAccess')
