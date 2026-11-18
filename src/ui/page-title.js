// One page title, many controllers: only the controller whose video played last writes
// its percentage, and the base title is the current title minus our prefix. Keeping a
// copy of the base instead lets one controller save another's prefix as the base.

const PREFIX = /^(\(\d+(?:\.\d+)?%\) )+/;

let owner = null;

const baseTitle = () => document.title.replace(PREFIX, '');

function setTitle(title) {
  // Writing an unchanged title still notifies the page's title observers.
  if (document.title !== title) {
    document.title = title;
  }
}

/** @param {object} controller - Now the one that shows its progress */
export function claimTitle(controller) {
  owner = controller;
}

/** Prefix the title with percent, if controller owns it. */
export function showTitleProgress(controller, percent) {
  if (controller === owner) {
    setTitle(`(${percent}%) ${baseTitle()}`);
  }
}

/** Remove the prefix, if controller owns the title; it keeps ownership. */
export function clearTitleProgress(controller) {
  if (controller === owner) {
    setTitle(baseTitle());
  }
}

/** Remove the prefix and give up ownership, for a controller that goes away. */
export function releaseTitle(controller) {
  clearTitleProgress(controller);
  if (controller === owner) {
    owner = null;
  }
}
