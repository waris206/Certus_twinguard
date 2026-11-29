import SmartDoor from './SmartDoor'
import Fire from './Fire'
import Devices from './Devices'
import { Presence } from './SensorPanels'
import { Rug } from './Furniture'
import { useSmartHome } from '../state/SmartHomeProvider'
import { anyActive, deviceByRole, liveValue } from '../state/selectors'

/**
 * The one room: furniture comes in as children. Devices are drawn from the registry, and
 * the scenery that reacts to them (the door leaf, fire, a person) follows the readings.
 */
export default function Room({ layout, children }) {
  const state = useSmartHome()
  const doorSensor = deviceByRole(state, 'front-door')
  const doorState = doorSensor && liveValue(state, doorSensor.id) === true ? 'open' : 'closed'

  return (
    <group>
      <Rug position={layout.floor.position} size={layout.floor.size} color={layout.floor.color} />

      {children}

      <SmartDoor {...layout.door} state={doorState} />
      <Devices />

      <Presence {...layout.presence} active={anyActive(state, 'motion')} />
      <Fire {...layout.fire} active={anyActive(state, 'flame')} />
    </group>
  )
}
