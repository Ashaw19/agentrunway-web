Pod::Spec.new do |s|
  s.name           = 'DriveTracker'
  s.version        = '1.0.0'
  s.summary        = 'Notices drives and measures their km, for the mileage log.'
  s.description    = s.summary
  s.license        = 'UNLICENSED'
  s.author         = 'Agent Runway Inc.'
  s.homepage       = 'https://agentrunway.ca'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.dependency 'ExpoNotifications'

  s.source_files = '*.swift'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
