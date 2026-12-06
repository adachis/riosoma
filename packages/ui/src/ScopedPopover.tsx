import { Popover as AriaPopover, type PopoverProps } from 'react-aria-components';
import { useOverlayScope } from './overlay-scope';

export function ScopedPopover({ render, ...props }: PopoverProps) {
  const { scope, scopeRef } = useOverlayScope();
  return (
    <>
      <span hidden ref={scopeRef} />
      <AriaPopover
        data-scheme={scope['data-scheme']}
        {...props}
        render={
          scope.dir
            ? (element, state) =>
                render ? render({ ...element, dir: scope.dir }, state) : <div {...element} dir={scope.dir} />
            : render
        }
      />
    </>
  );
}
