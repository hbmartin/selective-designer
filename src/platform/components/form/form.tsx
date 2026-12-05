import type {
  ComponentProps,
  ComponentType,
  PropsWithChildren,
  ReactNode,
} from 'react';

import { cn } from '@/platform/lib/tailwind/utils';
import { useHydrated } from '@/platform/hooks/use-hydrated';

import { frontendLogger } from '@/platform/telemetry/frontend-logger';

type FormLike = {
  AppForm: ComponentType<PropsWithChildren>;
  handleSubmit: () => unknown;
};

type FormProps = Omit<ComponentProps<'form'>, 'onSubmit' | 'children'> & {
  /**
   * The TanStack Form instance returned by `useAppForm`. Submission is
   * delegated to `form.handleSubmit()`; the `onSubmit` config on the form
   * itself is the only place that runs the actual side-effects.
   */
  form: FormLike;
  /**
   * Render the bare `<FormProvider>` shape without an HTML `<form>` element.
   * Useful when a parent already owns the form element or when the form is
   * embedded in non-form UI (e.g. dialog action bar).
   */
  noHtmlForm?: boolean;
  children?: ReactNode;
};

/**
 * Thin wrapper around an HTML form element that wires submission into the
 * TanStack Form instance. Subforms or composed pages can opt out of the
 * outer `<form>` via `noHtmlForm`.
 */
export const Form = ({
  form,
  noHtmlForm = false,
  className,
  children,
  ...rest
}: FormProps) => {
  const AppForm = form.AppForm;
  const hydrated = useHydrated();

  if (noHtmlForm) {
    return <AppForm>{children}</AppForm>;
  }

  return (
    <AppForm>
      <form
        noValidate
        {...rest}
        action="#"
        data-hydrated={hydrated}
        inert={!hydrated}
        className={cn('flex flex-1 flex-col', className)}
        onSubmit={(e) => {
          e.preventDefault();
          e.stopPropagation();
          // `handleSubmit` rejects when the form's `onSubmit` throws (a failed
          // mutation, for example). That handler has already told the user;
          // without a catch here the same failure also becomes an unhandled
          // promise rejection.
          void Promise.resolve(form.handleSubmit()).catch((error: unknown) => {
            frontendLogger.warn('form.submit_rejected', { error });
          });
        }}
      >
        {children}
      </form>
    </AppForm>
  );
};
