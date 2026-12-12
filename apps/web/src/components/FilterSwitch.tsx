import { ConfigProvider, Segmented, type SegmentedProps } from 'antd'
import { useWorkbench } from '../mobile/transport'

const underlineTheme = { token: { motion: false } }

// Mobile filters use an underline. Don't start the sliding pill animation,
// which can stay active when a second tap interrupts the first transition.
export function FilterSwitch<T extends string>(props: SegmentedProps<T>) {
  const {compact} = useWorkbench()
  const control = <Segmented<T> {...props}/>
  return compact ? <ConfigProvider theme={underlineTheme}>{control}</ConfigProvider> : control
}
