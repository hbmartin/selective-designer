import { Dialog as DialogPrimitive } from '@base-ui/react/dialog';

/**
 * Connects a `Dialog` to triggers rendered elsewhere, such as in list rows
 * that can remount while the dialog stays open.
 */
export const createDialogHandle = DialogPrimitive.createHandle;
