import os
import unittest
from pathlib import Path
from scripts.sglang_entrypoint import prepare_sigma_profile, prepare_command

class NativeSigmaLauncherTest(unittest.TestCase):
    def test_default_unchanged(self):
        args=["--model-path","/models/h3"]
        env={"PYTHONPATH":"/existing"}
        self.assertIs(prepare_sigma_profile(args,env,Path("/worker")),args)
        self.assertEqual(env,{"PYTHONPATH":"/existing"})

    def test_explicit_profile(self):
        env={"H3_NATIVE_SIGMA_EXTRA_STEPS":"3","PYTHONPATH":"/existing"}
        args=prepare_sigma_profile(["--model-path","/models/h3"],env,Path("/worker"))
        self.assertEqual(args[-2:],["--backend","sglang"])
        self.assertEqual(env["SGLANG_EXTERNAL_MODEL_PACKAGE"],"app.backends.h3_native_sigma_extension")
        self.assertEqual(env["PYTHONPATH"].split(os.pathsep),[str(Path("/worker")),"/existing"])
        self.assertEqual(prepare_command("kitchen_int8",args).count("--backend"),1)

    def test_fail_closed(self):
        for raw in ("0","9","nan",""):
            with self.assertRaises(RuntimeError):
                prepare_sigma_profile([],{"H3_NATIVE_SIGMA_EXTRA_STEPS":raw},Path("/worker"))
        for args,extra in ((["--backend","diffusers"],{}),([],{"SGLANG_EXTERNAL_MODEL_PACKAGE":"other"}),([],{"H3_NATIVE_SIGMA_VIDEO_CUTOFF":"nan"})):
            with self.assertRaises(RuntimeError):
                prepare_sigma_profile(args,{"H3_NATIVE_SIGMA_EXTRA_STEPS":"3",**extra},Path("/worker"))

if __name__=="__main__": unittest.main()
