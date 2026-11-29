import HouseStructure from './HouseStructure'
import Room from './Room'
import { Bed, CoffeeTable, Nightstand, SideTable, Sofa, Wardrobe } from './Furniture'
import { HOME_LAYOUT } from '../../shared/homeLayout.js'

export default function SmartHome({ ceiling }) {
  return (
    <group>
      <HouseStructure ceiling={ceiling} />

      <Room layout={HOME_LAYOUT}>
        <group userData={{ occluder: true }}>
          <Sofa position={[-5.0, 0, -0.4]} rotation={[0, Math.PI / 2, 0]} />
          <CoffeeTable position={[-3.5, 0, -0.4]} rotation={[0, Math.PI / 2, 0]} />
          <SideTable position={[-5.1, 0, -1.9]} />
          <Bed position={[2.4, 0, -2.8]} />
          <Nightstand position={[3.6, 0, -3.3]} />
          <Wardrobe position={[5.6, 0, 1.4]} />
        </group>
      </Room>
    </group>
  )
}
