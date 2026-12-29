/** The refusals of a package's settings, which a newer package of the publisher solves. */
export const settingsRefusals = {
  SETTINGS_DECLARATION_REQUIRED: 'This package does not declare its settings. Ask its publisher for a newer version.',
  CONFIGURATION_CONTRACT_WITHDRAWN: 'This package uses a settings contract that is no longer supported. Ask its publisher for a newer version.',
  PROVIDER_PERSONAL_SETTING: 'This provider declares personal settings, which providers cannot have. Ask its publisher for a newer version.',
}

/** Explain a Registry refusal without guessing which signed package is incompatible. */
export function dependencyError(code?: string | null): string | undefined {
  switch (code) {
    case 'DEPENDENCY_MISSING':
      return 'A required plugin or capability is missing or incompatible. Check the active versions before retrying. (DEPENDENCY_MISSING)'
    case 'DEPENDENCY_CYCLE':
      return 'These releases require each other. Choose compatible versions without a circular dependency. (DEPENDENCY_CYCLE)'
  }
}
