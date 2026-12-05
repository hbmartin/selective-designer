import {
  cloneElement,
  ComponentProps,
  KeyboardEvent,
  ReactElement,
  ReactNode,
  useTransition,
} from 'react';
import { useTranslation } from 'react-i18next';
import { useDisclosure } from 'react-use-disclosure';

import { Button } from '@/platform/components/ui/button';
import {
  ResponsiveDrawer,
  ResponsiveDrawerClose,
  ResponsiveDrawerContent,
  ResponsiveDrawerDescription,
  ResponsiveDrawerFooter,
  ResponsiveDrawerHeader,
  ResponsiveDrawerTitle,
} from '@/platform/components/ui/responsive-drawer';

type ConfirmActionResult = void | 'keep_open';

export const ConfirmResponsiveDrawer = (props: {
  enabled?: boolean;
  children: ReactElement<{ onClick: () => void }>;
  title?: ReactNode;
  description?: ReactNode;
  confirmAction: () => ConfirmActionResult | Promise<ConfirmActionResult>;
  confirmText?: ReactNode;
  confirmVariant?: ComponentProps<typeof Button>['variant'];
  cancelText?: ReactNode;
}) => {
  const { t } = useTranslation(['common', 'components']);
  const [isPending, startTransition] = useTransition();
  const { close, open, isOpen } = useDisclosure();

  const runConfirmAction = (closeAfterFulfillment: boolean) => {
    if (isPending) return;

    startTransition(async () => {
      const result = await props.confirmAction();
      if (closeAfterFulfillment && result !== 'keep_open') close();
    });
  };

  const displayHeading =
    !props.title && !props.description
      ? t('components:confirmResponsiveDrawer.heading')
      : props.title;

  if (props.enabled === false) {
    // eslint-disable-next-line @eslint-react/no-clone-element
    const childrenWithOnConfirm = cloneElement(props.children, {
      onClick: () => runConfirmAction(false),
    });
    return <>{childrenWithOnConfirm}</>;
  }

  // eslint-disable-next-line @eslint-react/no-clone-element
  const childrenWithOnOpen = cloneElement(props.children, {
    onClick: () => {
      open();
    },
  });

  const handleCancel = () => {
    if (isPending) return;
    close();
  };

  const handleConfirm = () => {
    runConfirmAction(true);
  };

  return (
    <>
      {childrenWithOnOpen}
      <ResponsiveDrawer
        open={isOpen}
        onOpenChange={(isOpen: boolean) => {
          if (isOpen) {
            open();
            return;
          }
          handleCancel();
        }}
      >
        <ResponsiveDrawerContent
          hideCloseButton
          className="sm:max-w-xs"
          onKeyDown={(e: KeyboardEvent<HTMLDivElement>) => {
            if (e.key !== 'Enter' || isPending) return;
            // Enter on a focused button or link already activates it. Without
            // this check, Enter on Cancel would confirm.
            if (
              e.target instanceof Element &&
              e.target.closest('button, a[href], [role="button"]')
            ) {
              return;
            }
            e.preventDefault();
            handleConfirm();
          }}
        >
          <ResponsiveDrawerHeader>
            <ResponsiveDrawerTitle>{displayHeading}</ResponsiveDrawerTitle>
            <ResponsiveDrawerDescription>
              {props.description}
            </ResponsiveDrawerDescription>
          </ResponsiveDrawerHeader>
          <ResponsiveDrawerFooter>
            <ResponsiveDrawerClose
              render={
                <Button
                  variant="secondary"
                  className="max-sm:w-full"
                  disabled={isPending}
                />
              }
            >
              {props.cancelText ??
                t('components:confirmResponsiveDrawer.cancelText')}
            </ResponsiveDrawerClose>
            <Button
              variant={props.confirmVariant ?? 'default'}
              className="max-sm:w-full"
              loading={isPending}
              onClick={handleConfirm}
            >
              {props.confirmText ??
                t('components:confirmResponsiveDrawer.confirmText')}
            </Button>
          </ResponsiveDrawerFooter>
        </ResponsiveDrawerContent>
      </ResponsiveDrawer>
    </>
  );
};
