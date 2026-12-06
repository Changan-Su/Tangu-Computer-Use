use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
use windows::Win32::System::WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED, RO_INIT_SINGLETHREADED};

pub(crate) struct WinRt;

impl WinRt {
    pub(crate) fn initialize() -> windows::core::Result<Self> {
        unsafe {
            match RoInitialize(RO_INIT_MULTITHREADED) {
                Err(error) if error.code() == RPC_E_CHANGED_MODE => {
                    RoInitialize(RO_INIT_SINGLETHREADED)?
                }
                result => result?,
            }
        }
        Ok(Self)
    }
}

impl Drop for WinRt {
    fn drop(&mut self) {
        // Every successful RoInitialize must be paired on this thread.
        unsafe { RoUninitialize() }
    }
}
