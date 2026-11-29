import { useSmartHome } from '../state/SmartHomeProvider'

const clock = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })

/** Everything that happened, newest first: doors, motion, fire, sensors joining or going quiet. */
export default function ActivityTab() {
  const { events } = useSmartHome()

  return (
    <section className="card">
      <h2>
        Activity <span className="count">{events.length}</span>
      </h2>
      {events.length ? (
        <ol className="event-list">
          {events.map((event) => (
            <li key={event.id} className={`event tone-${event.tone}`}>
              <time>{clock(event.ts)}</time>
              <span>{event.text}</span>
            </li>
          ))}
        </ol>
      ) : (
        <p className="empty">Nothing yet. Changes in the home show up here as they happen.</p>
      )}
    </section>
  )
}
